import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const queue: unknown[][] = [];
/** Every query chain resolves to the next queued result, whatever its shape. */
const chain = (): Record<string, unknown> => {
  const c: Record<string, unknown> = {};
  for (const m of ['select', 'selectDistinctOn', 'from', 'where', 'orderBy', 'limit']) c[m] = () => c;
  c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(queue.shift() ?? []).then(res, rej);
  return c;
};
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { select: () => chain(), selectDistinctOn: () => chain() },
}));

const findAccountById = vi.fn();
const readHeldItems = vi.fn();
const canSee = vi.fn();
const resolveConsentVersion = vi.fn();
vi.mock('@/services/accounts/account_store', () => ({ findAccountById: (...a: unknown[]) => findAccountById(...a) }));
vi.mock('@/services/accounts/account_summary', () => ({ readHeldItems: (...a: unknown[]) => readHeldItems(...a) }));
vi.mock('@/routes/v1/accounts/_account_access', () => ({ accountAccess: () => ({ canSee, scope: {} }) }));
vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: (...a: unknown[]) => resolveConsentVersion(...a) }));

const { resolveView, listConsentRecords, getConsentRecord } = await import('../read_consent_records');
const { currentChecker, latestAccountConsent, latestProfileConsent } = await import('../latest_consent');

const log = { warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const owner = { kind: 'owner' as const, account_id: ACCOUNT };
const child = { kind: 'owner' as const, account_id: ACCOUNT, subject_identity_id: 'idn-1' };
const org = { kind: 'org' as const, org_id: 'org-a', org_type: 'aggregator' as const, via: 'service' as const, scope: { kind: 'org' as const } };

const row = (over: Record<string, unknown> = {}) => ({
  id: 'cr-1',
  seq: 10,
  level: 'user',
  consentCategory: 'terms',
  actionType: null,
  actionStage: null,
  userId: ACCOUNT,
  itemId: null,
  actionId: null,
  network: 'blue_dot',
  brand: null,
  documentVersion: 2,
  source: 'consent_records',
  acceptedAt: new Date('2026-12-22T10:00:00Z'),
  createdAt: new Date('2026-12-22T10:00:00Z'),
  metadata: null,
  decision: 'given',
  givenBy: 'self',
  variant: 'adult',
  actorAccountId: ACCOUNT,
  actorClientId: null,
  onBehalfOrgId: null,
  channel: 'self',
  idempotencyKey: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  queue.length = 0;
  findAccountById.mockResolvedValue({ id: ACCOUNT, accountType: 'participant' });
  canSee.mockResolvedValue(true);
  readHeldItems.mockResolvedValue([{ item_id: ITEM }]);
  resolveConsentVersion.mockResolvedValue(2);
});

describe('resolveView', () => {
  it('owner: every row of their own account; another account is hidden', async () => {
    expect(await resolveView(owner, undefined, log)).toEqual({ accountId: ACCOUNT, itemIds: null, accountCategories: null });
    expect(await resolveView(owner, 'other', log)).toMatchObject({ status: 404 });
  });

  it("child session: the child's profiles plus terms and privacy", async () => {
    expect(await resolveView(child, undefined, log)).toEqual({
      accountId: ACCOUNT,
      itemIds: [ITEM],
      accountCategories: ['terms', 'privacy'],
    });
    readHeldItems.mockResolvedValueOnce('unavailable');
    expect(await resolveView(child, undefined, log)).toMatchObject({ status: 503 });
  });

  it('org: needs account_id and reach', async () => {
    expect(await resolveView(org, undefined, log)).toMatchObject({ status: 400 });
    findAccountById.mockResolvedValueOnce(null);
    expect(await resolveView(org, ACCOUNT, log)).toMatchObject({ status: 404 });
    canSee.mockResolvedValueOnce(false);
    expect(await resolveView(org, ACCOUNT, log)).toMatchObject({ status: 404 });
    canSee.mockResolvedValueOnce('unavailable');
    expect(await resolveView(org, ACCOUNT, log)).toMatchObject({ status: 503 });
    readHeldItems.mockResolvedValueOnce('unavailable');
    expect(await resolveView(org, ACCOUNT, log)).toMatchObject({ status: 503 });
    expect(await resolveView(org, ACCOUNT, log)).toMatchObject({ itemIds: [ITEM] });
  });
});

describe('listConsentRecords', () => {
  const query = { limit: 2, latest: false } as const;

  it('pages: next_cursor when there is more, none on the last page', async () => {
    queue.push([
      { row: row({ id: 'a', seq: 3 }), latest: true },
      { row: row({ id: 'b', seq: 2 }), latest: false },
      { row: row({ id: 'c', seq: 1 }), latest: false },
    ]);
    const page = await listConsentRecords(owner, query, log);
    if (!page.ok) throw new Error('refused');
    expect(page.data.map((r) => [r.consent_record_id, r.is_current])).toEqual([['a', true], ['b', false]]);
    expect(page.next_cursor).toBeDefined();

    queue.push([{ row: row({ id: 'c', seq: 1 }), latest: true }]);
    const next = await listConsentRecords(owner, { ...query, cursor: page.next_cursor }, log);
    expect(next).toMatchObject({ ok: true });
    expect(next).not.toHaveProperty('next_cursor');
  });

  it('applies every filter and refuses a cursor it did not issue', async () => {
    queue.push([]);
    const page = await listConsentRecords(
      owner,
      { ...query, latest: true, item_id: ITEM, action_id: ITEM, network: 'blue_dot', given_by: 'guardian', category: ['platform_terms'] },
      log,
    );
    expect(page).toEqual({ ok: true, data: [] });
    expect(await listConsentRecords(owner, { ...query, cursor: 'not-ours' }, log)).toMatchObject({ status: 400 });
    expect(await listConsentRecords(owner, { ...query, cursor: Buffer.from('{"x":1}').toString('base64url') }, log)).toMatchObject({
      status: 400,
    });
  });

  it('hides an item outside the view, and passes view refusals through', async () => {
    expect(await listConsentRecords(child, { ...query, item_id: 'elsewhere' }, log)).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    expect(await listConsentRecords(owner, { ...query, account_id: 'other' }, log)).toMatchObject({ status: 404 });
  });
});

describe('getConsentRecord', () => {
  it('reads a visible row; hides a missing or out-of-view one', async () => {
    queue.push([row()], [{ row: row(), latest: true }]);
    expect(await getConsentRecord(owner, 'cr-1', log)).toMatchObject({ ok: true, record: { is_current: true } });
    queue.push([]);
    expect(await getConsentRecord(owner, 'cr-1', log)).toMatchObject({ error: 'CONSENT_RECORD_NOT_FOUND' });
    queue.push([row({ userId: 'other' })]);
    expect(await getConsentRecord(owner, 'cr-1', log)).toMatchObject({ error: 'CONSENT_RECORD_NOT_FOUND' });
    queue.push([row()], []);
    expect(await getConsentRecord(child, 'cr-1', log)).toMatchObject({ error: 'CONSENT_RECORD_NOT_FOUND' });
  });

  it('answers 503 when reach cannot be checked', async () => {
    canSee.mockResolvedValueOnce('unavailable');
    queue.push([row()]);
    expect(await getConsentRecord(org, 'cr-1', log)).toMatchObject({ status: 503 });
  });
});

describe('latest consent helpers', () => {
  it('is_current: latest, given and at the current version', async () => {
    const isCurrent = currentChecker();
    expect(await isCurrent(row() as never, true)).toBe(true);
    expect(await isCurrent(row() as never, false)).toBe(false);
    expect(await isCurrent(row({ decision: 'withdrawn' }) as never, true)).toBe(false);
    expect(await isCurrent(row({ documentVersion: 1 }) as never, true)).toBe(false);
    expect(resolveConsentVersion).toHaveBeenCalledTimes(1); // memoised per tuple
    expect(await isCurrent(row({ consentCategory: 'unknown' }) as never, true)).toBe(false);
    await isCurrent(row({ consentCategory: 'action', actionType: 'connect', actionStage: 'accept', variant: 'u18' }) as never, true);
    expect(resolveConsentVersion).toHaveBeenLastCalledWith(
      expect.objectContaining({ category: 'action', stage: 'accept', variant: 'u18', actionType: 'connect' }),
    );
  });

  it('latestAccountConsent and latestProfileConsent read the latest rows', async () => {
    queue.push([row()]);
    expect(await latestAccountConsent(ACCOUNT)).toHaveLength(1);
    expect(await latestProfileConsent([])).toEqual(new Map());
    queue.push([row({ itemId: ITEM, consentCategory: 'profile_creation' }), row({ itemId: null })]);
    const map = await latestProfileConsent([ITEM]);
    expect([...map.keys()]).toEqual([ITEM]);
  });
});

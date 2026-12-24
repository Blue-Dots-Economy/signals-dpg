import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { CreateGuardianSignOffBody } from '@dpg/schemas';

const findAccountById = vi.fn();
const readItemById = vi.fn();
const readGuardianFacts = vi.fn();
const isEligibleGuardian = vi.fn();
const promoteItemOnProfileConsent = vi.fn();
const checkConsentVersion = vi.fn();
const recordConsent = vi.fn();
const actionRows: unknown[][] = [];

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    transaction: async (fn: (tx: unknown) => unknown) => fn('tx'),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => actionRows.shift() ?? [] }) }) }),
  },
}));
vi.mock('@dpg/database', () => ({ item_actions: { action_id: 'a.id' } }));
vi.mock('@/services/accounts/account_store', () => ({ findAccountById: (...a: unknown[]) => findAccountById(...a) }));
vi.mock('@/services/items/item_list_query', () => ({ readItemById: (...a: unknown[]) => readItemById(...a) }));
vi.mock('@/services/guardian_eligibility', () => ({
  ADULT_DECLARATION: 'adult_declaration',
  readGuardianFacts: (...a: unknown[]) => readGuardianFacts(...a),
  isEligibleGuardian: (...a: unknown[]) => isEligibleGuardian(...a),
}));
vi.mock('@/services/item_service', () => ({
  promoteItemOnProfileConsent: (...a: unknown[]) => promoteItemOnProfileConsent(...a),
}));
vi.mock('../ledger', () => ({
  checkConsentVersion: (...a: unknown[]) => checkConsentVersion(...a),
  recordConsent: (...a: unknown[]) => recordConsent(...a),
}));

const { planSignOff, writeSignOff } = await import('../guardian_sign_off');

const log = { error: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const ACTION = '33333333-3333-4333-8333-333333333333';
const minorYear = new Date().getFullYear() - 12;

const body = (over: Partial<CreateGuardianSignOffBody> = {}): CreateGuardianSignOffBody => ({
  item_id: ITEM,
  network: 'blue_dot',
  statements: [{ category: 'profile_creation', version: 1 }],
  ...over,
});
const item = (over: Record<string, unknown> = {}) => ({
  item_id: ITEM,
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  created_by: ACCOUNT,
  custodian_org_id: null,
  lifecycle_status: 'draft',
  subject_birth_year: minorYear,
  ...over,
});
const reach = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  actionRows.length = 0;
  findAccountById.mockResolvedValue({ id: ACCOUNT, age: 40 });
  readItemById.mockResolvedValue(item());
  reach.mockResolvedValue('ok');
  isEligibleGuardian.mockReturnValue(true);
  checkConsentVersion.mockImplementation(async (input: { version?: number }) => ({ ok: true, version: input.version ?? 3 }));
  recordConsent.mockImplementation(async (_tx: unknown, rows: unknown[]) => rows);
  promoteItemOnProfileConsent.mockResolvedValue({ promoted: true, blockedByLiveLimit: false });
});

describe('planSignOff', () => {
  it("plans a sign-off of the account's minor profile with server-side document versions", async () => {
    const plan = await planSignOff(body(), ACCOUNT, reach);
    expect(plan).toMatchObject({
      ok: true,
      documents: { terms: 3, privacy: 3, guardian_declaration: 3 },
      adultDeclaration: null,
      statements: [{ category: 'profile_creation', version: 1 }],
    });
    expect(checkConsentVersion).toHaveBeenCalledWith(expect.objectContaining({ category: 'guardian_declaration', variant: 'u18' }));
  });

  it('hides a profile that is missing, not the account’s, on another network or out of reach', async () => {
    readItemById.mockResolvedValueOnce(null);
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    readItemById.mockResolvedValueOnce(item({ created_by: 'x' }));
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    readItemById.mockResolvedValueOnce(item({ item_network: 'x' }));
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    reach.mockResolvedValueOnce('not_found');
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    reach.mockResolvedValueOnce('unavailable');
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ status: 503 });
  });

  it("refuses an adult's profile", async () => {
    readItemById.mockResolvedValueOnce(item({ subject_birth_year: null }));
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ status: 422, error: 'NOT_A_MINOR_PROFILE' });
  });

  it('refuses a known-minor guardian; an unknown age adds the adult declaration', async () => {
    isEligibleGuardian.mockReturnValue(false);
    findAccountById.mockResolvedValueOnce({ id: ACCOUNT, age: 15 });
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ error: 'GUARDIAN_NOT_ELIGIBLE' });
    findAccountById.mockResolvedValueOnce({ id: ACCOUNT, age: null });
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ ok: true, adultDeclaration: 3 });
    findAccountById.mockResolvedValueOnce({ id: ACCOUNT, age: null });
    checkConsentVersion.mockResolvedValueOnce({ ok: false, code: 'consent_not_configured' });
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ status: 422, error: 'CONSENT_NOT_CONFIGURED' });
  });

  it('refuses a stale statement version with the current one, and an unconfigured document', async () => {
    checkConsentVersion.mockImplementation(async (input: { version?: number; category: string }) =>
      input.category === 'profile_creation' ? { ok: false, code: 'consent_version_stale', currentVersion: 2 } : { ok: true, version: 3 },
    );
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ status: 409, current_version: 2 });
    checkConsentVersion.mockResolvedValueOnce({ ok: false, code: 'unknown_brand' });
    expect(await planSignOff(body(), ACCOUNT, reach)).toMatchObject({ error: 'UNKNOWN_BRAND' });
  });

  it.each([
    [{ category: 'profile_creation', version: 1, stage: 'initiate' }, 'only used for action'],
    [{ category: 'action', version: 1 }, 'action_type and stage are required'],
    [{ category: 'action', version: 1, action_type: 'connect', stage: 'accept' }, 'action_id is required'],
  ] as const)('refuses statement shape %#', async (statement, text) => {
    const out = await planSignOff(body({ statements: [statement] }), ACCOUNT, reach);
    expect(out).toMatchObject({ status: 400 });
    expect('message' in out ? out.message : '').toContain(text);
  });

  it('checks an action statement against its action', async () => {
    const statement = { category: 'action', version: 1, action_type: 'connect', stage: 'accept', action_id: ACTION } as const;
    actionRows.push([]);
    expect(await planSignOff(body({ statements: [statement] }), ACCOUNT, reach)).toMatchObject({ error: 'ACTION_NOT_FOUND' });
    actionRows.push([{ action_type: 'connect', source_item_id: 'x', target_item_id: ITEM }]);
    expect(await planSignOff(body({ statements: [statement] }), ACCOUNT, reach)).toMatchObject({
      ok: true,
      statements: [{ category: 'action', action_id: ACTION, stage: 'accept' }],
    });
    const initiate = { category: 'action', version: 1, action_type: 'connect', stage: 'initiate' } as const;
    expect(await planSignOff(body({ statements: [initiate] }), ACCOUNT, reach)).toMatchObject({
      statements: [{ action_id: null }],
    });
  });
});

describe('writeSignOff', () => {
  const planned = async (b: CreateGuardianSignOffBody) => {
    const plan = await planSignOff(b, ACCOUNT, reach);
    if (!plan.ok) throw new Error('refused');
    return plan;
  };

  it('writes the declaration, documents and statements as the guardian, then promotes', async () => {
    findAccountById.mockResolvedValueOnce({ id: ACCOUNT, age: null });
    isEligibleGuardian.mockReturnValueOnce(false);
    const plan = await planned(body({ brand: 'alimco' }));
    const out = await writeSignOff(body({ brand: 'alimco' }), plan, { idempotencyKey: 'k', log });
    const [, rows, meta] = recordConsent.mock.calls[0] ?? [];
    expect(rows.map((r: { consentCategory: string; level: string }) => [r.consentCategory, r.level])).toEqual([
      ['adult_declaration', 'user'],
      ['guardian_declaration', 'item'],
      ['terms', 'item'],
      ['privacy', 'item'],
      ['profile_creation', 'item'],
    ]);
    expect(rows.every((r: { givenBy: string; brand: string }) => r.givenBy === 'guardian' && r.brand === 'alimco')).toBe(true);
    expect(meta).toEqual({ actor: `account:${ACCOUNT}`, channel: 'self', idempotencyKey: 'k' });
    expect(out).toMatchObject({ ok: true, changed: { item_id: ITEM, item_domain: 'seeker' } });
  });

  it('a full live limit keeps the profile a draft with a message; action-only does not promote', async () => {
    promoteItemOnProfileConsent.mockResolvedValueOnce({ promoted: false, blockedByLiveLimit: true });
    const out = await writeSignOff(body(), await planned(body()), { idempotencyKey: null, log });
    expect(out).toMatchObject({ message: expect.stringContaining('Live profile limit') });
    expect(out).not.toHaveProperty('changed');

    const actionOnly = body({ statements: [{ category: 'action', version: 1, action_type: 'connect', stage: 'initiate' }] });
    promoteItemOnProfileConsent.mockClear();
    const written = await writeSignOff(actionOnly, await planned(actionOnly), { idempotencyKey: null, log });
    expect(promoteItemOnProfileConsent).not.toHaveBeenCalled();
    expect(written.rows.at(-1)).toMatchObject({ consentCategory: 'action', actionStage: 'initiate', actionId: null });
  });
});

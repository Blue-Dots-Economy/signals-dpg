import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { CreateConsentRecordBody } from '@dpg/schemas';

const findAccountById = vi.fn();
const canSee = vi.fn();
const readItemById = vi.fn();
const assertCustody = vi.fn();
const readGuardianFacts = vi.fn();
const isEligibleGuardian = vi.fn();
const hasAcceptedTermsAndPrivacy = vi.fn();
const promoteItemOnProfileConsent = vi.fn();
const writePauseTransition = vi.fn();
const checkConsentVersion = vi.fn();
const latestConsent = vi.fn();
const recordConsent = vi.fn();
const actionRows: unknown[][] = [];

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    transaction: async (fn: (tx: unknown) => unknown) => fn('tx'),
    select: () => ({ from: () => ({ where: () => ({ limit: async () => actionRows.shift() ?? [] }) }) }),
  },
}));
vi.mock('@dpg/database', () => ({ item_actions: { action_id: 'a.id' } }));
const networkConfig = vi.fn();
const consentWithdrawn = vi.fn();
vi.mock('../account_consent_gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account_consent_gate')>()),
  accountConsentWithdrawn: (...a: unknown[]) => consentWithdrawn(...a),
}));
vi.mock('@/network_configs', () => ({ getNetworkConfigById: (...a: unknown[]) => networkConfig(...a) }));
vi.mock('@/services/accounts/account_store', () => ({ findAccountById: (...a: unknown[]) => findAccountById(...a) }));
vi.mock('@/routes/v1/accounts/_account_access', () => ({ accountAccess: () => ({ canSee }) }));
vi.mock('@/services/items/item_list_query', () => ({ readItemById: (...a: unknown[]) => readItemById(...a) }));
vi.mock('@/services/authz/caller', () => ({ assertCustody: (...a: unknown[]) => assertCustody(...a) }));
vi.mock('@/services/guardian_eligibility', () => ({
  readGuardianFacts: (...a: unknown[]) => readGuardianFacts(...a),
  isEligibleGuardian: (...a: unknown[]) => isEligibleGuardian(...a),
}));
vi.mock('@/services/consent_acceptance', () => ({
  hasAcceptedTermsAndPrivacy: (...a: unknown[]) => hasAcceptedTermsAndPrivacy(...a),
}));
vi.mock('@/services/item_service', () => ({
  promoteItemOnProfileConsent: (...a: unknown[]) => promoteItemOnProfileConsent(...a),
}));
vi.mock('@/services/items/change_lifecycle', () => ({
  writePauseTransition: (...a: unknown[]) => writePauseTransition(...a),
}));
const lockProfileOwner = vi.fn();
vi.mock('@/services/minor_profile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/minor_profile')>()),
  lockProfileOwner: (...a: unknown[]) => lockProfileOwner(...a),
}));
vi.mock('../ledger', () => ({
  checkConsentVersion: (...a: unknown[]) => checkConsentVersion(...a),
  latestConsent: (...a: unknown[]) => latestConsent(...a),
  recordConsent: (...a: unknown[]) => recordConsent(...a),
}));

const { createConsentRecord, shapeRefusal } = await import('../create_consent_record');

const log = { error: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const ACTION = '33333333-3333-4333-8333-333333333333';
const owner = { kind: 'owner' as const, account_id: ACCOUNT };
const child = { kind: 'owner' as const, account_id: ACCOUNT, subject_identity_id: 'idn-1' };
const org = { kind: 'org' as const, org_id: 'org-a', org_type: 'aggregator' as const, via: 'service' as const };
const ctx = (caller: unknown = owner, guardianApproved = false, exec?: unknown) => ({
  caller,
  actor: `account:${ACCOUNT}`,
  guardianApproved,
  idempotencyKey: null,
  log,
  ...(exec === undefined ? {} : { exec }),
}) as never;

const body = (over: Partial<CreateConsentRecordBody> = {}): CreateConsentRecordBody => ({
  network: 'blue_dot',
  category: 'platform_terms',
  decision: 'given',
  version: 1,
  ...over,
});
const profileBody = (over: Partial<CreateConsentRecordBody> = {}) =>
  body({ category: 'profile_creation', item_id: ITEM, ...over });
const item = (over: Record<string, unknown> = {}) => ({
  item_id: ITEM,
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  created_by: ACCOUNT,
  custodian_org_id: 'org-a',
  lifecycle_status: 'draft',
  subject_birth_year: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  actionRows.length = 0;
  findAccountById.mockResolvedValue({ id: ACCOUNT, age: 30, accountType: 'participant' });
  canSee.mockResolvedValue(true);
  readItemById.mockResolvedValue(item());
  assertCustody.mockResolvedValue('ok');
  isEligibleGuardian.mockReturnValue(true);
  hasAcceptedTermsAndPrivacy.mockResolvedValue(true);
  promoteItemOnProfileConsent.mockResolvedValue({ promoted: false, blockedByLiveLimit: false });
  writePauseTransition.mockResolvedValue(null);
  checkConsentVersion.mockResolvedValue({ ok: true, version: 1 });
  latestConsent.mockResolvedValue({ decision: 'given', documentVersion: 4 });
  consentWithdrawn.mockResolvedValue(false);
  recordConsent.mockImplementation(async (_tx: unknown, rows: unknown[]) => rows.map((r) => ({ ...(r as object), id: 'cr-1' })));
});

describe('shapeRefusal', () => {
  it.each([
    [body({ version: undefined }), 'version is required'],
    [body({ item_id: ITEM }), 'not used for account consent'],
    [body({ category: 'profile_creation' }), 'item_id is required'],
    [profileBody({ stage: 'initiate' }), 'only used for action'],
    [body({ category: 'action', item_id: ITEM }), 'action_type and stage are required'],
    [body({ category: 'action', item_id: ITEM, action_type: 'connect', stage: 'accept' }), 'action_id is required'],
  ])('refuses %#', (b, text) => {
    expect(shapeRefusal(b)?.message).toContain(text);
  });

  it('accepts a withdrawal without a version, and complete action bodies', () => {
    expect(shapeRefusal(body({ decision: 'withdrawn', version: undefined }))).toBeNull();
    expect(shapeRefusal(body({ category: 'action', item_id: ITEM, action_type: 'connect', stage: 'initiate' }))).toBeNull();
  });
});

describe('createConsentRecord: account consent', () => {
  it('records for the signed-in owner with the server variant and self channel', async () => {
    const out = await createConsentRecord(body({ channel: 'voice' }), ctx());
    expect(out.ok).toBe(true);
    const [, rows, meta] = recordConsent.mock.calls[0] ?? [];
    expect(rows[0]).toMatchObject({ level: 'user', consentCategory: 'terms', variant: 'adult', givenBy: 'self', source: 'consent_records' });
    expect(meta).toMatchObject({ channel: 'self', onBehalfOrgId: null });
  });

  it('answers the held row and writes none when the same consent is already current (§2f)', async () => {
    const held = { id: 'held', decision: 'given', documentVersion: 1, brand: null };
    latestConsent.mockResolvedValueOnce(held);
    const out = await createConsentRecord(body(), ctx());
    expect(out).toEqual({ ok: true, row: held, existing: true });
    expect(recordConsent).not.toHaveBeenCalled();
    // Another brand, or another version, is a new record.
    latestConsent.mockResolvedValueOnce({ ...held, brand: 'alimco' });
    expect(await createConsentRecord(body(), ctx())).not.toHaveProperty('existing');
  });

  it('writes in the transaction it is given', async () => {
    const transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn('outer-tx'));
    await createConsentRecord(body(), ctx(owner, false, { transaction }));
    expect(transaction).toHaveBeenCalled();
    expect(recordConsent.mock.calls[0]?.[0]).toBe('outer-tx');
  });

  it("refuses a minor's account consent for any caller, as /accounts does; a withdrawal is not gated", async () => {
    findAccountById.mockResolvedValue({ id: ACCOUNT, age: 15 });
    expect(await createConsentRecord(body(), ctx())).toMatchObject({ status: 422, error: 'U18_NOT_ALLOWED' });
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ error: 'U18_NOT_ALLOWED' });
    latestConsent.mockResolvedValueOnce({ decision: 'given', documentVersion: 1 });
    await createConsentRecord(body({ decision: 'withdrawn', version: undefined }), ctx());
    expect(checkConsentVersion).toHaveBeenCalledWith(expect.objectContaining({ variant: 'u18', category: 'terms' }));
  });

  it('an org cannot give account consent again after the holder withdrew it; the holder can', async () => {
    findAccountById.mockResolvedValue({ id: ACCOUNT, age: 30, onboardedByOrgId: 'org-a' });
    consentWithdrawn.mockResolvedValue(true);
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({
      status: 422,
      error: 'CONSENT_REQUIRED',
    });
    expect(consentWithdrawn).toHaveBeenCalledWith(ACCOUNT, 'blue_dot', expect.anything());
    expect(recordConsent).not.toHaveBeenCalled();
    expect(await createConsentRecord(body(), ctx())).toMatchObject({ ok: true });
  });

  it('an org needs a known age on a network with a guardian-gated domain', async () => {
    findAccountById.mockResolvedValue({ id: ACCOUNT, age: null, onboardedByOrgId: 'org-a' });
    networkConfig.mockResolvedValue({ domains: [{ id: 'seeker', guardian_consent_required: true }] });
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ error: 'AGE_REQUIRED' });
    networkConfig.mockResolvedValue({ domains: [{ id: 'seeker' }] });
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ ok: true });
    networkConfig.mockRejectedValueOnce(new Error('config'));
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ ok: true });
    // The owner of an unknown age is not gated.
    networkConfig.mockResolvedValue({ domains: [{ id: 'seeker', guardian_consent_required: true }] });
    expect(await createConsentRecord(body(), ctx())).toMatchObject({ ok: true });
  });

  it("hides another account from an owner, and a missing account", async () => {
    expect(await createConsentRecord(body({ account_id: ITEM }), ctx())).toMatchObject({ status: 404 });
    findAccountById.mockResolvedValue(null);
    expect(await createConsentRecord(body(), ctx())).toMatchObject({ error: 'ACCOUNT_NOT_FOUND' });
  });

  it('refuses a child session on account consent', async () => {
    expect(await createConsentRecord(body(), ctx(child))).toMatchObject({ status: 403, error: 'SUBJECT_SCOPE_FORBIDDEN' });
  });

  it('org: needs account_id, respects reach, and records the org and its channel', async () => {
    expect(await createConsentRecord(body(), ctx(org))).toMatchObject({ status: 400 });
    canSee.mockResolvedValueOnce('unavailable');
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ status: 503 });
    canSee.mockResolvedValueOnce(false);
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ status: 404 });
    findAccountById.mockResolvedValueOnce(null);
    expect(await createConsentRecord(body({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ status: 404 });
    await createConsentRecord(body({ account_id: ACCOUNT, channel: 'bulk' }), ctx(org));
    expect(recordConsent.mock.calls[0]?.[2]).toMatchObject({ channel: 'bulk', onBehalfOrgId: 'org-a' });
  });

  it('org cannot withdraw account consent', async () => {
    expect(await createConsentRecord(body({ account_id: ACCOUNT, decision: 'withdrawn' }), ctx(org))).toMatchObject({
      error: 'CONSENT_NOT_WITHDRAWABLE',
    });
  });

  it('maps version check failures', async () => {
    checkConsentVersion.mockResolvedValueOnce({ ok: false, code: 'consent_version_stale', currentVersion: 3 });
    expect(await createConsentRecord(body(), ctx())).toMatchObject({ status: 409, error: 'CONSENT_VERSION_STALE', current_version: 3 });
    checkConsentVersion.mockResolvedValueOnce({ ok: false, code: 'unknown_brand' });
    expect(await createConsentRecord(body(), ctx())).toMatchObject({ status: 422, error: 'UNKNOWN_BRAND' });
  });

  it('a withdrawal records the held version, and refuses when none is held', async () => {
    const out = await createConsentRecord(body({ decision: 'withdrawn', version: undefined }), ctx());
    expect(out).toMatchObject({ ok: true });
    expect(recordConsent.mock.calls[0]?.[1][0]).toMatchObject({ decision: 'withdrawn', documentVersion: 4 });
    expect(checkConsentVersion).toHaveBeenCalledWith(expect.not.objectContaining({ version: expect.anything() }));
    latestConsent.mockResolvedValueOnce({ decision: 'withdrawn', documentVersion: 4 });
    expect(await createConsentRecord(body({ decision: 'withdrawn' }), ctx())).toMatchObject({ error: 'CONSENT_RECORD_NOT_FOUND' });
  });
});

describe('createConsentRecord: profile and action consent', () => {
  it('hides an item that is not the account’s, on another network, or out of custody', async () => {
    readItemById.mockResolvedValueOnce(item({ created_by: 'someone' }));
    expect(await createConsentRecord(profileBody(), ctx())).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    readItemById.mockResolvedValueOnce(item({ item_network: 'other' }));
    expect(await createConsentRecord(profileBody(), ctx())).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    assertCustody.mockResolvedValueOnce('not_found');
    expect(await createConsentRecord(profileBody(), ctx())).toMatchObject({ error: 'ITEM_NOT_FOUND' });
    assertCustody.mockResolvedValueOnce('unavailable');
    expect(await createConsentRecord(profileBody(), ctx())).toMatchObject({ status: 503 });
  });

  it('needs terms and privacy before profile consent', async () => {
    hasAcceptedTermsAndPrivacy.mockResolvedValueOnce(false);
    expect(await createConsentRecord(profileBody(), ctx())).toMatchObject({ error: 'CONSENT_PREREQUISITE_MISSING' });
  });

  it('given profile consent promotes; a full live limit leaves a message', async () => {
    promoteItemOnProfileConsent.mockResolvedValueOnce({ promoted: true, blockedByLiveLimit: false });
    const promoted = await createConsentRecord(profileBody(), ctx());
    expect(promoted).toMatchObject({ ok: true, changed: { item_id: ITEM, item_domain: 'seeker' } });
    promoteItemOnProfileConsent.mockResolvedValueOnce({ promoted: false, blockedByLiveLimit: true });
    const blocked = await createConsentRecord(profileBody(), ctx());
    expect(blocked).toMatchObject({ ok: true, message: expect.stringContaining('Live profile limit') });
    expect(blocked).not.toHaveProperty('changed');
  });

  it('withdrawn profile consent pauses a live profile only', async () => {
    readItemById.mockResolvedValueOnce(item({ lifecycle_status: 'live' }));
    const paused = await createConsentRecord(profileBody({ decision: 'withdrawn' }), ctx());
    expect(paused).toMatchObject({ ok: true, changed: { item_id: ITEM } });
    expect(writePauseTransition).toHaveBeenCalledWith('tx', ITEM, 'live', 'paused', `account:${ACCOUNT}`);
    writePauseTransition.mockResolvedValueOnce('PAUSE_REQUIRES_LIVE');
    expect(await createConsentRecord(profileBody({ decision: 'withdrawn' }), ctx())).not.toHaveProperty('changed');
  });

  it('a withdrawal takes the owner lock first and does not trust the status read before it (#1283)', async () => {
    readItemById.mockResolvedValueOnce(item({ lifecycle_status: 'paused' }));
    const out = await createConsentRecord(profileBody({ decision: 'withdrawn' }), ctx());
    expect(lockProfileOwner).toHaveBeenCalledWith('tx', ACCOUNT);
    expect(lockProfileOwner.mock.invocationCallOrder[0]).toBeLessThan(recordConsent.mock.invocationCallOrder[0]!);
    // An unpause that committed meanwhile made it live: the conditional write pauses it.
    expect(out).toMatchObject({ changed: { item_id: ITEM } });
  });

  it("a minor's profile: orgs are refused, a child session needs the code, the guardian must be eligible", async () => {
    readItemById.mockResolvedValue(item({ subject_birth_year: new Date().getFullYear() - 12 }));
    expect(await createConsentRecord(profileBody({ account_id: ACCOUNT }), ctx(org))).toMatchObject({ error: 'U18_NOT_ALLOWED' });
    expect(await createConsentRecord(profileBody(), ctx(child))).toMatchObject({ error: 'GUARDIAN_SIGN_OFF_REQUIRED' });
    isEligibleGuardian.mockReturnValueOnce(false);
    expect(await createConsentRecord(profileBody(), ctx())).toMatchObject({ error: 'GUARDIAN_NOT_ELIGIBLE' });
    const ok = await createConsentRecord(profileBody(), ctx(child, true));
    expect(ok.ok).toBe(true);
    expect(recordConsent.mock.calls.at(-1)?.[1][0]).toMatchObject({ givenBy: 'guardian', source: 'guardian', variant: 'u18' });
  });

  it('action consent cannot be withdrawn and must name a matching action', async () => {
    const action = (over: Partial<CreateConsentRecordBody> = {}) =>
      body({ category: 'action', item_id: ITEM, action_type: 'connect', stage: 'accept', action_id: ACTION, ...over });
    expect(await createConsentRecord(action({ decision: 'withdrawn' }), ctx())).toMatchObject({ error: 'CONSENT_NOT_WITHDRAWABLE' });
    actionRows.push([]);
    expect(await createConsentRecord(action(), ctx())).toMatchObject({ error: 'ACTION_NOT_FOUND' });
    actionRows.push([{ action_type: 'connect', source_item_id: 'x', target_item_id: ITEM }]);
    const ok = await createConsentRecord(action(), ctx());
    expect(ok).toMatchObject({ ok: true });
    expect(ok).not.toHaveProperty('changed');
    expect(recordConsent.mock.calls.at(-1)?.[1][0]).toMatchObject({ source: 'action', actionId: ACTION, actionStage: 'accept' });
    const initiate = await createConsentRecord(action({ stage: 'initiate', action_id: undefined }), ctx());
    expect(initiate.ok).toBe(true);
  });

  it('throws when the insert returns no row', async () => {
    recordConsent.mockResolvedValueOnce([]);
    await expect(createConsentRecord(body(), ctx())).rejects.toThrow('no row');
  });
});

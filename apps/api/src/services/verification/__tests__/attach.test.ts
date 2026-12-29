import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProfileCustody } from '@/services/authz/profile_reach';

const KEY = Buffer.alloc(32, 7).toString('base64');
const PROPERTIES = { name: { type: 'string' }, email: { type: 'string', format: 'email' } };
const SETTINGS = {
  enabled: true,
  level: 'verification',
  bulk_upload_confirmation: 'mandatory',
  fields: { required: ['name'], optional: ['email'] },
};
const ITEM_ID = '0b4396c3-1dd2-4fb8-ad20-28364249871a';
const RECORD_ID = 'urn:uuid:5f0c2b1e-8a4d-4c1b-9d7e-2a3b4c5d6e7f';

const state = vi.hoisted(() => ({
  selects: [] as unknown[][],
  txSelects: [] as unknown[][],
  current: undefined as Record<string, unknown> | undefined,
  writes: [] as Array<Record<string, unknown>>,
  config: { hash_key: '', did_host: 'rc.example' as string | undefined, did_fetch_base_url: undefined as string | undefined, normalisation_version: 1, hash_key_version: 1 },
}));

function chain(rows: () => unknown[]) {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'innerJoin', 'where']) c[m] = () => c;
  c.limit = async () => rows();
  c.for = async () => rows();
  return c;
}

const TX = { select: () => chain(() => state.txSelects.shift() ?? []) };

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: () => chain(() => state.selects.shift() ?? []),
    transaction: async (fn: (tx: unknown) => unknown) => fn(TX),
  },
}));
vi.mock('@/config', () => ({ verificationConfig: state.config }));
const saveResponse = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/services/idempotency', () => ({ saveResponse }));
vi.mock('@/utils/item_decrypt', () => ({
  decryptItemPrivate: ({ item_state }: { item_state: Record<string, unknown> }) => ({ mergedState: item_state }),
}));
vi.mock('@/routes/v1/admin/_participant_items.js', () => ({ servedNetworks: () => ['blue_dot'] }));
vi.mock('../records.js', () => ({
  settingsFor: vi.fn(async () => SETTINGS),
  itemSchemaProperties: vi.fn(async () => PROPERTIES),
  itemKeyMatch: vi.fn(() => undefined),
}));
vi.mock('../signature.js', () => ({ checkSignedRecord: vi.fn(async () => ({ ok: true })) }));
vi.mock('../store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store.js')>();
  return {
    ...real,
    loadCurrentRow: vi.fn(async () => state.current),
    writeVerification: vi.fn(async (_tx: unknown, input: Record<string, unknown>) => {
      state.writes.push(input);
      return {
        id: 'row-1',
        recordId: 'row-1',
        itemId: ITEM_ID,
        recordStatus: input.status,
        attributes: input.attributes,
        verifiedBy: 'org-1',
        updatedAt: new Date('2026-12-24T10:00:00.000Z'),
        version: 2,
      };
    }),
  };
});

const { attachVerification } = await import('../attach.js');
const { currentFieldHashes } = await import('../hashing.js');
const records = await import('../records.js');
const signature = await import('../signature.js');

const PROFILE = { name: 'Ganga', email: 'ganga@example.com' };
const HASHES = currentFieldHashes({ state: PROFILE, properties: PROPERTIES, fields: SETTINGS.fields, key: KEY, normalisationVersion: 1 });

function signedRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: RECORD_ID,
    type: 'BlueDotsVerification',
    issuer: { id: 'did:web:rc.example:org-1', name: 'Org One' },
    organisationId: 'org-1',
    profileRef: ITEM_ID,
    profileType: 'seeker',
    attributes: HASHES,
    issuedAt: '2026-12-09T10:00:00.000Z',
    proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:web:rc.example:org-1#key-1' },
    ...overrides,
  };
}

function itemRow(overrides: Record<string, unknown> = {}) {
  return { network: 'blue_dot', domain: 'seeker', itemType: 'profile_1.0', lifecycle: 'live', custodian_org_id: 'org-1', custodian_coordinator_id: 'c-1', sourceId: null, ...overrides };
}

const locked = (lifecycle = 'live', orgId = 'org-1', coordinatorId = 'c-1') => [{ itemState: PROFILE, itemPrivateState: null, lifecycle, orgId, coordinatorId }];

const input = (overrides: Record<string, unknown> = {}) => ({
  actor: 'account:test',
  actingOrgId: 'org-1',
  reaches: async (p: ProfileCustody) => (p.custodian_org_id === 'org-1' ? ('ok' as const) : ('not_found' as const)),
  itemId: ITEM_ID,
  source: 'individual' as const,
  uploadId: null,
  signedRecord: signedRecord(),
  ...overrides,
});

function entries(fields: string[], valid = true) {
  return Object.fromEntries(fields.map((f) => [f, { ...HASHES[f], valid, verified_by: 'org-0', verified_at: '2026-12-01T00:00:00.000Z' }]));
}

function activeRow(over: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    recordId: RECORD_ID,
    itemId: ITEM_ID,
    network: 'blue_dot',
    domain: 'seeker',
    recordStatus: 'active',
    attributes: entries(['name', 'email']),
    needsReview: false,
    fieldsToCheckAgain: [],
    normalisationVersion: 1,
    verifiedBy: 'org-1',
    updatedAt: new Date('2026-12-20T10:00:00.000Z'),
    version: 3,
    ...over,
  };
}

describe('attachVerification', () => {
  beforeEach(() => {
    state.selects = [];
    state.txSelects = [];
    state.writes = [];
    state.current = undefined;
    state.config.hash_key = KEY;
    state.config.did_host = 'rc.example';
    vi.clearAllMocks();
  });

  it('404s when the profile is not on this instance, or another organisation looks after it', async () => {
    state.selects = [[]];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 404, error: 'ITEM_NOT_FOUND_OR_FORBIDDEN' });
    state.selects = [[itemRow({ custodian_org_id: 'org-2' })]];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 404 });
  });

  it('409s when verification is off for the profile type or the hash key is not set', async () => {
    vi.mocked(records.settingsFor).mockResolvedValueOnce(null);
    state.selects = [[itemRow()]];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 409, error: 'VERIFICATION_NOT_ENABLED' });
    state.config.hash_key = '';
    state.selects = [[itemRow()]];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 409, error: 'VERIFICATION_NOT_ENABLED' });
  });

  it('409s for a draft that did not come from this upload, and when the profile stopped being live before the lock', async () => {
    state.selects = [[itemRow({ lifecycle: 'draft', sourceId: 'upload-1' })]];
    expect(await attachVerification(input({ source: 'bulk_upload', uploadId: 'upload-2' }))).toMatchObject({ ok: false, status: 409, error: 'NOT_VERIFIABLE' });
    state.selects = [[itemRow()], []];
    state.txSelects = [locked('paused')];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 409, error: 'NOT_VERIFIABLE' });
  });

  it('404s when the profile moved to another organisation before the lock, and writes nothing', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [locked('live', 'org-2')];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 404, error: 'ITEM_NOT_FOUND_OR_FORBIDDEN' });
    expect(state.writes).toHaveLength(0);
  });

  it('400s when the record names another profile, or its id belongs to another profile', async () => {
    state.selects = [[itemRow()]];
    expect(await attachVerification(input({ signedRecord: signedRecord({ profileRef: 'other' }) }))).toMatchObject({ ok: false, status: 400, error: 'INVALID_RECORD' });
    state.selects = [[itemRow()], [activeRow({ itemId: 'other' })]];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 400, error: 'INVALID_RECORD' });
  });

  it('answers a replay of the record on the row with 200 and no write', async () => {
    state.selects = [[itemRow()], [activeRow()]];
    const result = await attachVerification(input());
    expect(result).toMatchObject({ ok: true, created: false, body: { record_id: RECORD_ID, status: 'verified', signed: true, verified_fields: ['email', 'name'], version: 3 } });
    expect(signature.checkSignedRecord).not.toHaveBeenCalled();
    expect(state.writes).toHaveLength(0);
  });

  it('409s a stale record that a later save moved past', async () => {
    state.selects = [[itemRow()], [activeRow({ recordStatus: 'superseded' })]];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED' });
  });

  it('503s when the issuer cannot be reached and 422s on a bad signature', async () => {
    vi.mocked(signature.checkSignedRecord).mockResolvedValueOnce({ ok: false, error: 'ISSUER_UNREACHABLE', message: 'x' });
    state.selects = [[itemRow()], []];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 503 });
    vi.mocked(signature.checkSignedRecord).mockResolvedValueOnce({ ok: false, error: 'INVALID_SIGNATURE', message: 'x' });
    state.selects = [[itemRow()], []];
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 422 });
  });

  it('no lists: a record of every filled field makes a new profile Verified and stores the signing', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [locked()];
    const result = await attachVerification(input());
    expect(result).toMatchObject({ ok: true, created: true, body: { status: 'verified', signed: true, verified_fields: ['email', 'name'] } });
    expect(state.writes[0]).toMatchObject({ status: 'active', bumpItem: true, signing: { kind: 'sign', recordId: RECORD_ID, issuerOrgId: 'org-1', actingOrgId: 'org-1' } });
  });

  it('no lists: a record that does not match the filled fields is refused with the fields named', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [locked()];
    const stale = signedRecord({ attributes: { name: HASHES.name } });
    expect(await attachVerification(input({ signedRecord: stale }))).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED', changed_fields: ['email'] });
    expect(state.writes).toHaveLength(0);
  });

  it('a part-way tick with no record saves Pending and signs nothing', async () => {
    state.selects = [[itemRow()]];
    state.txSelects = [locked()];
    const result = await attachVerification(input({ signedRecord: null, verify: { email: HASHES.email?.hash } }));
    expect(result).toMatchObject({ ok: true, created: true, body: { status: 'pending', signed: false, verified_fields: ['email'] } });
    expect(state.writes[0]).toMatchObject({ status: 'pending', signing: { kind: 'clear' }, reviewFields: ['name'] });
  });

  it('refuses a save that makes the profile Verified without a record, and a record nothing asked for', async () => {
    state.selects = [[itemRow()]];
    state.txSelects = [locked()];
    expect(await attachVerification(input({ signedRecord: null, verify: { name: HASHES.name?.hash } }))).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED' });
    state.current = activeRow();
    state.selects = [[itemRow()], []];
    state.txSelects = [locked()];
    expect(await attachVerification(input({ signedRecord: signedRecord({ id: 'urn:uuid:00000000-0000-4000-8000-000000000001' }), verify: { name: HASHES.name?.hash } }))).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED' });
  });

  it('revoking a required field of a Verified profile makes it Pending and empties the record', async () => {
    state.current = activeRow();
    state.selects = [[itemRow()]];
    state.txSelects = [locked()];
    const result = await attachVerification(input({ signedRecord: null, revoke: ['name'] }));
    expect(result).toMatchObject({ ok: true, created: false, changed: true, body: { status: 'pending', signed: false } });
    expect(state.writes[0]).toMatchObject({ status: 'pending', signing: { kind: 'clear' } });
  });

  it('a revoke-only of a check-again entry is written and leaves the detail not checked', async () => {
    state.current = activeRow({ attributes: { ...entries(['name']), ...entries(['email'], false) }, needsReview: true, fieldsToCheckAgain: ['email'] });
    state.selects = [[itemRow()]];
    state.txSelects = [locked()];
    const result = await attachVerification(input({ signedRecord: null, revoke: ['email'] }));
    expect(result).toMatchObject({ ok: true, created: false, changed: true, body: { status: 'verified', signed: false, verified_fields: ['name'] } });
    expect(state.writes[0]).toMatchObject({ status: 'active', signing: { kind: 'keep' }, reviewFields: ['email'] });
    expect(state.writes[0]?.attributes).not.toHaveProperty('email');
  });

  it('a pending row whose required fields all stand is signed by an empty save with a record, and refused without one', async () => {
    state.current = activeRow({ recordStatus: 'pending', recordId: 'row-1', needsReview: false });
    state.selects = [[itemRow()], []];
    state.txSelects = [locked()];
    const result = await attachVerification(input({ verify: {}, revoke: [] }));
    expect(result).toMatchObject({ ok: true, created: false, changed: true, body: { status: 'verified', signed: true } });
    expect(state.writes[0]).toMatchObject({ status: 'active', signing: { kind: 'sign', recordId: RECORD_ID } });
    state.writes = [];
    state.selects = [[itemRow()]];
    state.txSelects = [locked()];
    expect(await attachVerification(input({ signedRecord: null, verify: {}, revoke: [] }))).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED' });
    expect(state.writes).toHaveLength(0);
  });

  it('a save that changes nothing answers 200 and stores that response for the key', async () => {
    const scope = { callerId: 'svc|org-1', route: 'aggregator.verification.attach', key: 'k1', requestHash: 'h' };
    state.current = activeRow();
    state.selects = [[itemRow()]];
    state.txSelects = [locked()];
    const result = await attachVerification(input({ signedRecord: null, verify: { name: HASHES.name?.hash }, idempotency: scope }));
    expect(result).toMatchObject({ ok: true, created: false, body: { status: 'verified', signed: false } });
    expect(state.writes).toHaveLength(0);
    expect(saveResponse).toHaveBeenCalledWith(TX, scope, 200, result.ok ? result.body : null);
  });

  it('stores the Idempotency-Key response in the save transaction on a write, and not on a refusal', async () => {
    const scope = { callerId: 'svc|org-1', route: 'aggregator.verification.attach', key: 'k1', requestHash: 'h' };
    state.selects = [[itemRow()], []];
    state.txSelects = [locked()];
    const result = await attachVerification({ ...input(), idempotency: scope });
    expect(saveResponse).toHaveBeenCalledWith(TX, scope, 201, result.ok ? result.body : null);
    saveResponse.mockClear();
    state.selects = [[itemRow()], []];
    state.txSelects = [locked('paused')];
    expect(await attachVerification({ ...input(), idempotency: scope })).toMatchObject({ ok: false, status: 409 });
    expect(saveResponse).not.toHaveBeenCalled();
  });

  it('takes ticks off any draft, but refuses to tick on one outside its upload', async () => {
    state.current = activeRow();
    state.selects = [[itemRow({ lifecycle: 'draft', sourceId: 'upload-1' })]];
    state.txSelects = [locked('draft')];
    const result = await attachVerification(input({ signedRecord: null, verify: {}, revoke: ['name'] }));
    expect(result).toMatchObject({ ok: true, created: false, changed: true, body: { status: 'pending', signed: false } });
    expect(state.writes[0]).toMatchObject({ status: 'pending', signing: { kind: 'clear' } });
    state.selects = [[itemRow({ lifecycle: 'draft' })]];
    expect(await attachVerification(input({ signedRecord: null, verify: { email: HASHES.email?.hash }, revoke: ['name'] }))).toMatchObject({ ok: false, status: 409, error: 'NOT_VERIFIABLE' });
    state.selects = [[itemRow({ lifecycle: 'draft' })]];
    expect(await attachVerification(input({ signedRecord: null }))).toMatchObject({ ok: false, status: 409, error: 'NOT_VERIFIABLE' });
    state.selects = [[itemRow({ lifecycle: 'paused' })]];
    expect(await attachVerification(input({ signedRecord: null, revoke: ['name'] }))).toMatchObject({ ok: false, status: 409, error: 'NOT_VERIFIABLE' });
  });

  it('verifies a draft that came from the same bulk upload', async () => {
    state.selects = [[itemRow({ lifecycle: 'draft', sourceId: 'upload-1' })], []];
    state.txSelects = [locked('draft')];
    expect(await attachVerification(input({ source: 'bulk_upload', uploadId: 'upload-1' }))).toMatchObject({ ok: true, created: true });
    expect(state.writes[0]).toMatchObject({ signing: { source: 'bulk_upload', uploadId: 'upload-1' } });
  });
});

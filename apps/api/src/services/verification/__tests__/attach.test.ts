import { beforeEach, describe, expect, it, vi } from 'vitest';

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
  updates: [] as Array<Record<string, unknown>>,
  inserted: [] as Array<Record<string, unknown>>,
  config: { hash_key: '', did_host: 'rc.example' as string | undefined, did_fetch_base_url: undefined as string | undefined, normalisation_version: 1, hash_key_version: 1 },
}));

function chain(rows: () => unknown[]) {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'innerJoin', 'where']) c[m] = () => c;
  c.limit = async () => rows();
  c.for = async () => rows();
  return c;
}

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: () => chain(() => state.selects.shift() ?? []),
    transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        select: () => chain(() => state.txSelects.shift() ?? []),
        update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { state.updates.push(values); } }) }),
        insert: () => ({
          values: (values: Record<string, unknown>) => ({
            returning: async () => {
              state.inserted.push(values);
              return [{ ...values, signatureCheckedAt: values.signatureCheckedAt }];
            },
          }),
        }),
      }),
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

const { attachVerification } = await import('../attach.js');
const { computeVerificationFields } = await import('../hashing.js');
const records = await import('../records.js');
const signature = await import('../signature.js');

const PROFILE = { name: 'Ganga', email: 'ganga@example.com' };

function attributesFor(profile: Record<string, unknown>) {
  return computeVerificationFields({ state: profile, properties: PROPERTIES, fields: SETTINGS.fields, key: KEY, normalisationVersion: 1 })
    .attributes;
}

function signedRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: RECORD_ID,
    type: 'BlueDotsVerification',
    issuer: { id: 'did:web:rc.example:org-1', name: 'Org One' },
    organisationId: 'org-1',
    profileRef: ITEM_ID,
    profileType: 'seeker',
    attributes: attributesFor(PROFILE),
    issuedAt: '2026-12-09T10:00:00.000Z',
    proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:web:rc.example:org-1#key-1' },
    ...overrides,
  };
}

function itemRow(overrides: Record<string, unknown> = {}) {
  return {
    network: 'blue_dot',
    domain: 'seeker',
    itemType: 'profile_1.0',
    itemState: PROFILE,
    itemPrivateState: null,
    lifecycle: 'live',
    custodian: 'org-1',
    sourceId: null,
    ...overrides,
  };
}

const input = (overrides: Record<string, unknown> = {}) => ({
  actor: 'account:test',
  actingOrgId: 'org-1',
  itemId: ITEM_ID,
  source: 'individual' as const,
  uploadId: null,
  signedRecord: signedRecord(),
  ...overrides,
});

describe('attachVerification', () => {
  beforeEach(() => {
    state.selects = [];
    state.txSelects = [];
    state.updates = [];
    state.inserted = [];
    state.config.hash_key = KEY;
    state.config.did_host = 'rc.example';
    vi.mocked(records.settingsFor).mockResolvedValue(SETTINGS as never);
    vi.mocked(signature.checkSignedRecord).mockResolvedValue({ ok: true });
  });

  it('404s when the profile is not on this instance', async () => {
    expect(await attachVerification(input())).toMatchObject({ ok: false, status: 404, error: 'ITEM_NOT_FOUND_OR_FORBIDDEN' });
  });

  it('409s when verification is off for the profile type', async () => {
    state.selects = [[itemRow()]];
    vi.mocked(records.settingsFor).mockResolvedValue(null);
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'VERIFICATION_NOT_ENABLED' });
  });

  it('409s when the hash key is not set', async () => {
    state.selects = [[itemRow()]];
    state.config.hash_key = '';
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'VERIFICATION_NOT_ENABLED' });
  });

  it('404s when another organisation onboarded the profile', async () => {
    state.selects = [[itemRow({ custodian: 'org-2' })]];
    expect(await attachVerification(input())).toMatchObject({ status: 404, error: 'ITEM_NOT_FOUND_OR_FORBIDDEN' });
  });

  it('409s for a draft that did not come from this upload', async () => {
    state.selects = [[itemRow({ lifecycle: 'draft', sourceId: 'upload-1' })]];
    expect(await attachVerification(input({ source: 'bulk_upload', uploadId: 'upload-2' }))).toMatchObject({
      status: 409,
      error: 'NOT_VERIFIABLE',
    });
  });

  it('400s when the record names another profile', async () => {
    state.selects = [[itemRow()]];
    const result = await attachVerification(input({ signedRecord: signedRecord({ profileRef: 'someone-else' }) }));
    expect(result).toMatchObject({ status: 400, error: 'INVALID_RECORD' });
  });

  it('returns the stored record again for a repeated attach', async () => {
    const existing = { recordId: RECORD_ID, itemId: ITEM_ID, recordStatus: 'active', signatureCheckedAt: new Date('2026-12-09T10:01:00Z'), verifiedBy: 'org-1' };
    state.selects = [[itemRow()], [existing]];
    const result = await attachVerification(input());
    expect(result).toMatchObject({ ok: true, created: false, body: { record_id: RECORD_ID, superseded_record_id: null } });
  });

  it.each(['invalid', 'superseded'])('409s a repeated attach whose stored record is now %s', async (recordStatus) => {
    state.selects = [[itemRow()], [{ recordId: RECORD_ID, itemId: ITEM_ID, recordStatus }]];
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'RECORD_NOT_ACTIVE' });
  });

  it('names the changed fields when the stored record was invalidated by an edit', async () => {
    state.selects = [[itemRow()], [{ recordId: RECORD_ID, itemId: ITEM_ID, recordStatus: 'invalid', statusReason: 'edited', changedFields: ['name'] }]];
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'RECORD_NOT_ACTIVE', changed_fields: ['name'] });
  });

  it('400s when the record id is already used by another profile', async () => {
    state.selects = [[itemRow()], [{ recordId: RECORD_ID, itemId: 'other' }]];
    expect(await attachVerification(input())).toMatchObject({ status: 400, error: 'INVALID_RECORD' });
  });

  it('503s when the issuer cannot be reached and 422s on a bad signature', async () => {
    state.selects = [[itemRow()], [], [itemRow()], []];
    vi.mocked(signature.checkSignedRecord).mockResolvedValueOnce({ ok: false, error: 'ISSUER_UNREACHABLE', message: 'down' });
    expect(await attachVerification(input())).toMatchObject({ status: 503, error: 'ISSUER_UNREACHABLE' });
    vi.mocked(signature.checkSignedRecord).mockResolvedValueOnce({ ok: false, error: 'INVALID_SIGNATURE', message: 'bad' });
    expect(await attachVerification(input())).toMatchObject({ status: 422, error: 'INVALID_SIGNATURE' });
  });

  it('409s when the profile stopped being live before the lock', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [[{ itemState: PROFILE, itemPrivateState: null, lifecycle: 'paused' }]];
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'NOT_VERIFIABLE' });
  });

  it('409s with the changed fields when the profile changed after signing', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [[{ itemState: { ...PROFILE, email: 'new@example.com' }, itemPrivateState: null, lifecycle: 'live' }]];
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'DETAILS_CHANGED', changed_fields: ['email'] });
  });

  it('409s with the missing required fields', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [[{ itemState: { email: 'ganga@example.com' }, itemPrivateState: null, lifecycle: 'live' }]];
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'DETAILS_CHANGED', changed_fields: ['name'] });
  });

  it('409s when the profile is already verified with nothing new to check', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [[{ itemState: PROFILE, itemPrivateState: null, lifecycle: 'live' }], [{ recordId: 'old', fieldsToCheckAgain: [] }]];
    expect(await attachVerification(input())).toMatchObject({ status: 409, error: 'NOTHING_TO_CHECK' });
  });

  it('stores the record, supersedes the old one and marks the profile verified', async () => {
    state.selects = [[itemRow()], []];
    state.txSelects = [[{ itemState: PROFILE, itemPrivateState: null, lifecycle: 'live' }], [{ recordId: 'old', fieldsToCheckAgain: ['email'] }]];
    const result = await attachVerification(input());
    expect(result).toMatchObject({ ok: true, created: true, body: { record_id: RECORD_ID, status: 'verified', superseded_record_id: 'old' } });
    expect(state.updates).toEqual([
      expect.objectContaining({ recordStatus: 'superseded', updatedBy: 'account:test', version: expect.anything() }),
      { verification_status: 'verified', updated_by: 'account:test', version: expect.anything() },
    ]);
    expect(state.inserted[0]).toMatchObject({
      recordId: RECORD_ID,
      source: 'individual',
      recordStatus: 'active',
      issuerOrgId: 'org-1',
      createdBy: 'account:test',
      updatedBy: 'account:test',
    });
  });

  it('stores the Idempotency-Key response in the attach transaction, and only on a new record', async () => {
    const scope = { callerId: 'svc|org-1', route: 'aggregator.verification.attach', key: 'k1', requestHash: 'h' };
    state.selects = [[itemRow()], []];
    state.txSelects = [[{ itemState: PROFILE, itemPrivateState: null, lifecycle: 'live' }], []];
    const result = await attachVerification({ ...input(), idempotency: scope });
    expect(result).toMatchObject({ ok: true, created: true });
    expect(saveResponse).toHaveBeenCalledWith(expect.objectContaining({ insert: expect.any(Function) }), scope, 201, result.ok ? result.body : null);

    saveResponse.mockClear();
    state.selects = [[itemRow()], []];
    state.txSelects = [[{ itemState: PROFILE, itemPrivateState: null, lifecycle: 'paused' }]];
    expect(await attachVerification({ ...input(), idempotency: scope })).toMatchObject({ ok: false, status: 409 });
    expect(saveResponse).not.toHaveBeenCalled();
  });

  it('verifies a draft that came from the same bulk upload', async () => {
    state.selects = [[itemRow({ lifecycle: 'draft', sourceId: 'upload-1' })], []];
    state.txSelects = [[{ itemState: PROFILE, itemPrivateState: null, lifecycle: 'draft' }], []];
    const result = await attachVerification(input({ source: 'bulk_upload', uploadId: 'upload-1' }));
    expect(result).toMatchObject({ ok: true, created: true, body: { superseded_record_id: null } });
    expect(state.inserted[0]).toMatchObject({ source: 'bulk_upload', uploadId: 'upload-1' });
  });
});

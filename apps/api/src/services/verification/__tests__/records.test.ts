import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = Buffer.alloc(32, 7).toString('base64');
const SETTINGS = {
  enabled: true as const,
  level: 'verification' as const,
  bulk_upload_confirmation: 'mandatory' as const,
  fields: { required: ['phone', 'name', 'years'], optional: ['email', 'trade'] },
};

const state = vi.hoisted(() => ({ rows: [] as unknown[], config: { hash_key: '', normalisation_version: 1 } }));

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => Object.assign(Promise.resolve(state.rows), { orderBy: async () => state.rows }) }),
    }),
  },
}));
vi.mock('@/config', () => ({ verificationConfig: state.config }));
vi.mock('@/feature_configs', () => ({ getVerificationSettings: vi.fn(async () => SETTINGS) }));
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => ({
    domains: [
      {
        id: 'seeker',
        item_schemas: {
          profile: {
            properties: {
              name: { type: 'string' },
              phone: { type: 'string' },
              email: { type: 'string' },
              work: { type: 'string' },
              years: { type: 'string', 'x-show-if': { work: ['Worked before'] } },
              trade: { type: 'string', 'x-show-if': { work: ['Worked before'] } },
            },
          },
        },
      },
      { id: 'provider', item_schemas: { profile: 'not-an-object' } },
    ],
  })),
}));

const { buildItemVerificationBlock, buildVerificationBlock, itemSchemaProperties, loadCurrentRows, loadVerificationRows, settingsFor, verificationSummary } =
  await import('../records.js');
const { currentFieldHashes } = await import('../hashing.js');

const KEY_OF_ITEM = { network: 'blue_dot', domain: 'seeker', itemType: 'profile', itemId: 'item-1' };

function row(overrides: Record<string, unknown>) {
  return {
    itemId: 'item-1',
    recordStatus: 'active',
    statusReason: null,
    changedFields: [],
    fieldsToCheckAgain: [],
    attributes: {},
    verifiedBy: 'org-1',
    signatureCheckedAt: new Date('2026-12-09T10:00:00Z'),
    ...overrides,
  };
}

describe('verification records', () => {
  beforeEach(() => {
    state.rows = [];
    state.config.hash_key = KEY;
  });

  it('reads schema properties, and none for an unknown or malformed schema', async () => {
    expect(Object.keys(await itemSchemaProperties(KEY_OF_ITEM))).toEqual(['name', 'phone', 'email', 'work', 'years', 'trade']);
    expect(await itemSchemaProperties({ ...KEY_OF_ITEM, domain: 'provider' })).toEqual({});
    expect(await itemSchemaProperties({ ...KEY_OF_ITEM, domain: 'missing' })).toEqual({});
  });

  it('keeps the newest active and invalid row per profile', async () => {
    expect((await loadVerificationRows([])).size).toBe(0);
    state.rows = [
      row({ recordId: 'a2' }),
      row({ recordId: 'i2', recordStatus: 'invalid' }),
      row({ recordId: 'a1' }),
      row({ recordId: 'i1', recordStatus: 'invalid' }),
      row({ recordId: 'b1', itemId: 'item-2' }),
    ];
    const map = await loadVerificationRows([KEY_OF_ITEM, { ...KEY_OF_ITEM, itemId: 'item-2' }]);
    expect(map.get('item-1')?.active?.recordId).toBe('a2');
    expect(map.get('item-1')?.lastInvalid?.recordId).toBe('i2');
    expect(map.get('item-2')?.active?.recordId).toBe('b1');
  });

  it('is not applicable when verification is off or the hash key is missing', async () => {
    expect((await buildVerificationBlock({ key: KEY_OF_ITEM, state: {}, settings: null, rows: undefined })).status).toBe('not_applicable');
    state.config.hash_key = '';
    expect((await buildVerificationBlock({ key: KEY_OF_ITEM, state: {}, settings: SETTINGS, rows: undefined })).status).toBe('not_applicable');
  });

  it('is pending with the missing fields and the fields an edit changed', async () => {
    const block = await buildVerificationBlock({
      key: KEY_OF_ITEM,
      state: { name: 'Ganga' },
      settings: SETTINGS,
      rows: { lastInvalid: row({ recordStatus: 'invalid', statusReason: 'edited', changedFields: ['name'] }) as never },
    });
    expect(block).toMatchObject({
      status: 'pending',
      required: ['name', 'phone'],
      optional: ['email'],
      missing_required: ['phone'],
      changed_fields: ['name'],
      verified_by: null,
      to_sign: null,
    });
  });

  it('is verified with the record details and the attributes to sign', async () => {
    const block = await buildVerificationBlock({
      key: KEY_OF_ITEM,
      state: { name: 'Ganga', phone: '+919876543210' },
      settings: SETTINGS,
      rows: { active: row({ fieldsToCheckAgain: ['email'] }) as never },
    });
    expect(block).toMatchObject({
      status: 'verified',
      missing_required: [],
      changed_fields: [],
      fields_to_check_again: ['email'],
      verified_by: 'org-1',
      verified_at: '2026-12-09T10:00:00.000Z',
    });
    expect(Object.keys(block.to_sign?.attributes ?? {}).sort()).toEqual(['name', 'phone']);
  });

  it('lists as verified what was signed, not what the current settings would sign', async () => {
    // Signed: name and trade. `phone` is in the settings and filled in, but no
    // one signed it, so it is not ticked. `trade` is due a re-check.
    const block = await buildVerificationBlock({
      key: KEY_OF_ITEM,
      state: { name: 'Ganga', phone: '+919876543210', email: 'g@example.org', trade: 'Welding' },
      settings: SETTINGS,
      rows: {
        active: row({
          attributes: { name: { hash: 'h1', required: true }, email: { hash: 'h2', required: false }, trade: { hash: 'h3', required: false } },
          fieldsToCheckAgain: ['trade'],
        }) as never,
      },
    });
    expect(block.verified_fields).toEqual(['email', 'name']);
  });

  it('keeps the signed fields on a verified profile that now misses a required field', async () => {
    const block = await buildVerificationBlock({
      key: KEY_OF_ITEM,
      state: { name: 'Ganga' },
      settings: SETTINGS,
      rows: { active: row({ attributes: { name: { hash: 'h1', required: true } } }) as never },
    });
    expect(block.to_sign).toBeNull();
    expect(block.verified_fields).toEqual(['name']);
  });

  it('lists no verified fields while pending or not applicable', async () => {
    const pending = await buildVerificationBlock({ key: KEY_OF_ITEM, state: { name: 'Ganga' }, settings: SETTINGS, rows: undefined });
    expect(pending.verified_fields).toEqual([]);
    const off = await buildVerificationBlock({ key: KEY_OF_ITEM, state: {}, settings: null, rows: undefined });
    expect(off.verified_fields).toEqual([]);
  });

  it('leaves hidden fields out of every list, even with a stored value or an old flag', async () => {
    const block = await buildVerificationBlock({
      key: KEY_OF_ITEM,
      state: { name: 'Ganga', work: 'Fresher', years: '2 Years', trade: 'Welding' },
      settings: SETTINGS,
      rows: { lastInvalid: row({ recordStatus: 'invalid', statusReason: 'edited', changedFields: ['name', 'years'] }) as never },
    });
    expect(block).toMatchObject({ required: ['name', 'phone'], optional: ['email'], missing_required: ['phone'], changed_fields: ['name'] });

    const verified = await buildVerificationBlock({
      key: KEY_OF_ITEM,
      state: { name: 'Ganga', phone: '+919876543210', work: 'Fresher', trade: 'Welding' },
      settings: SETTINGS,
      rows: { active: row({ fieldsToCheckAgain: ['email', 'trade'] }) as never },
    });
    expect(verified.fields_to_check_again).toEqual(['email']);
  });

  it('reads settings for the profile domain', async () => {
    expect(await settingsFor(KEY_OF_ITEM)).toEqual(SETTINGS);
  });
});

describe('item verification block (v2)', () => {
  beforeEach(() => {
    state.rows = [];
    state.config.hash_key = KEY;
  });

  const hashes = (values: Record<string, unknown>, normalisationVersion = 1) =>
    currentFieldHashes({
      state: values,
      properties: { name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' } },
      fields: SETTINGS.fields,
      key: KEY,
      normalisationVersion,
    });

  it('loads the current row of each profile, keyed by item', async () => {
    expect((await loadCurrentRows([])).size).toBe(0);
    state.rows = [row({ itemId: 'item-1', recordStatus: 'pending' }), row({ itemId: 'item-2' })];
    const map = await loadCurrentRows(['item-1', 'item-2']);
    expect(map.get('item-1')?.recordStatus).toBe('pending');
    expect(map.get('item-2')?.recordStatus).toBe('active');
  });

  it('summarises a row as its status, signer and signing time, and as pending while not signed', () => {
    const active = row({ issuedAt: new Date('2026-12-01T09:00:00Z') });
    expect(verificationSummary(SETTINGS, active as never)).toEqual({ status: 'verified', verified_by: 'org-1', verified_at: '2026-12-01T09:00:00.000Z' });
    expect(verificationSummary(SETTINGS, row({ recordStatus: 'pending', verifiedBy: null }) as never)).toEqual({
      status: 'pending',
      verified_by: null,
      verified_at: null,
    });
    expect(verificationSummary(SETTINGS, undefined).status).toBe('pending');
    expect(verificationSummary(null, undefined).status).toBe('not_applicable');
  });

  it('gives each shown detail its state, the current hashes and the v1 lists in their v2 meaning', async () => {
    const values = { name: 'Ganga', phone: '+919876543210', email: 'g@example.org', work: 'Fresher' };
    const current = hashes(values);
    const block = await buildItemVerificationBlock({
      key: KEY_OF_ITEM,
      state: values,
      settings: SETTINGS,
      row: row({
        recordStatus: 'active',
        needsReview: true,
        issuedAt: new Date('2026-12-01T09:00:00Z'),
        normalisationVersion: 1,
        attributes: {
          name: { hash: current.name?.hash, required: true, valid: true },
          phone: { hash: 'old', required: true, valid: false },
        },
      }) as never,
    });
    expect(block.fields).toEqual({
      name: { state: 'verified', required: true },
      phone: { state: 'check_again', required: true },
      email: { state: 'not_checked', required: false },
    });
    expect(block.current).toEqual(current);
    expect(block).toMatchObject({
      status: 'verified',
      verified_at: '2026-12-01T09:00:00.000Z',
      needs_review: true,
      pending_recheck: ['phone'],
      verified_fields: ['name'],
      changed_fields: ['phone'],
      fields_to_check_again: ['email'],
      missing_required: [],
      required: ['name', 'phone'],
      optional: ['email'],
    });
    expect(block.to_sign).toEqual({ attributes: current });
  });

  it('gives the current hashes of what is filled even while a required detail is empty', async () => {
    const block = await buildItemVerificationBlock({ key: KEY_OF_ITEM, state: { name: 'Ganga' }, settings: SETTINGS, row: undefined });
    expect(block.fields).toMatchObject({ name: { state: 'not_checked' }, phone: { state: 'not_added' }, email: { state: 'not_added' } });
    expect(Object.keys(block.current)).toEqual(['name']);
    expect(block).toMatchObject({ status: 'pending', missing_required: ['phone'], to_sign: null, needs_review: true, verified_by: null });
  });

  it('hashes with the row normalisation version, not the configured one', async () => {
    state.config.normalisation_version = 2;
    const values = { name: 'Ganga' };
    const block = await buildItemVerificationBlock({
      key: KEY_OF_ITEM,
      state: values,
      settings: SETTINGS,
      row: row({ recordStatus: 'pending', normalisationVersion: 1, attributes: {} }) as never,
    });
    expect(block.current).toEqual(hashes(values, 1));
    state.config.normalisation_version = 1;
  });

  it('leaves hidden details out and is not applicable when verification is off', async () => {
    const block = await buildItemVerificationBlock({
      key: KEY_OF_ITEM,
      state: { name: 'Ganga', work: 'Fresher', years: '2 Years', trade: 'Welding' },
      settings: SETTINGS,
      row: undefined,
    });
    expect(Object.keys(block.fields).sort()).toEqual(['email', 'name', 'phone']);
    expect(Object.keys(block.current)).toEqual(['name']);
    const off = await buildItemVerificationBlock({ key: KEY_OF_ITEM, state: {}, settings: null, row: undefined });
    expect(off).toMatchObject({ status: 'not_applicable', fields: {}, current: {}, needs_review: false, pending_recheck: [] });
  });

  it('reads a profile with no row as needing review only when a shown detail is filled', async () => {
    const filled = await buildItemVerificationBlock({ key: KEY_OF_ITEM, state: { email: 'g@example.org' }, settings: SETTINGS, row: undefined });
    expect(filled.needs_review).toBe(true);
    const empty = await buildItemVerificationBlock({ key: KEY_OF_ITEM, state: {}, settings: SETTINGS, row: undefined });
    expect(empty.needs_review).toBe(false);
    const stored = await buildItemVerificationBlock({
      key: KEY_OF_ITEM,
      state: { email: 'g@example.org' },
      settings: SETTINGS,
      row: row({ recordStatus: 'pending', needsReview: false, normalisationVersion: 1, attributes: {} }) as never,
    });
    expect(stored.needs_review).toBe(false);
  });
});

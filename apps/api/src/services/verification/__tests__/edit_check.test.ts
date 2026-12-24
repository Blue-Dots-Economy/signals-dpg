import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = Buffer.alloc(32, 7).toString('base64');
const PROPERTIES = {
  name: { type: 'string' },
  email: { type: 'string', format: 'email' },
  trade: { type: 'string' },
  work: { type: 'string' },
  years: { type: 'string', 'x-show-if': { work: ['Worked before'] } },
};
const SETTINGS = {
  enabled: true as const,
  level: 'verification' as const,
  bulk_upload_confirmation: 'mandatory' as const,
  fields: { required: ['name', 'years'], optional: ['email', 'trade'] },
};

const store = vi.hoisted(() => ({ row: undefined as Record<string, unknown> | undefined, writes: [] as Array<Record<string, unknown>> }));

vi.mock('@/config', () => ({ verificationConfig: { hash_key: KEY } }));
vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('../records.js', () => ({
  settingsFor: vi.fn(async () => SETTINGS),
  itemSchemaProperties: vi.fn(async () => PROPERTIES),
}));
vi.mock('../store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store.js')>();
  return {
    ...real,
    loadCurrentRow: vi.fn(async () => store.row),
    writeVerification: vi.fn(async (_tx: unknown, input: Record<string, unknown>) => {
      store.writes.push(input);
      return store.row;
    }),
  };
});

const { applyVerificationEditCheck } = await import('../edit_check.js');
const records = await import('../records.js');
const { currentFieldHashes } = await import('../hashing.js');

const ITEM = { network: 'blue_dot', domain: 'seeker', itemType: 'profile', itemId: 'item-1' };
const VERIFIED = { name: 'Ganga', email: 'ganga@example.com', work: 'Worked before', years: '3' };
const tx = {} as never;

function rowFor(state: Record<string, unknown>, over: { status?: string; invalid?: string[] } = {}) {
  const hashes = currentFieldHashes({ state, properties: PROPERTIES, fields: SETTINGS.fields, key: KEY, normalisationVersion: 1 });
  const attributes = Object.fromEntries(
    Object.entries(hashes).map(([f, a]) => [f, { ...a, valid: !(over.invalid ?? []).includes(f), verified_by: 'org-1', verified_at: '2026-12-01T00:00:00.000Z' }]),
  );
  return { id: 'row-1', attributes, recordStatus: over.status ?? 'active', needsReview: false, fieldsToCheckAgain: [], normalisationVersion: 1 };
}

function lastWrite() {
  const w = store.writes.at(-1);
  if (!w) throw new Error('nothing written');
  return w as { status: string; reviewFields: string[]; signing: { kind: string }; attributes: Record<string, { valid: boolean }>; bumpItem: boolean };
}

describe('applyVerificationEditCheck', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.writes = [];
    store.row = rowFor(VERIFIED);
  });

  it('does nothing for a profile with no current row', async () => {
    store.row = undefined;
    expect(await applyVerificationEditCheck(tx, ITEM, VERIFIED, { name: 'x' }, 'account:a')).toBe('none');
    expect(store.writes).toHaveLength(0);
  });

  it('does nothing when the fields sent are unchanged', async () => {
    expect(await applyVerificationEditCheck(tx, ITEM, VERIFIED, { ...VERIFIED }, 'account:a')).toBe('none');
    expect(store.writes).toHaveLength(0);
  });

  it('an edited optional field stops standing, the profile stays Verified and keeps its record', async () => {
    const state = { ...VERIFIED, email: 'new@example.com' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { email: 'new@example.com' }, 'account:a')).toBe('flagged');
    const w = lastWrite();
    expect(w).toMatchObject({ status: 'active', signing: { kind: 'keep' }, reviewFields: ['email'], bumpItem: false });
    expect(w.attributes.email?.valid).toBe(false);
    expect(w.attributes.name?.valid).toBe(true);
  });

  it('an edited required field sends the profile to pending and empties the record', async () => {
    const state = { ...VERIFIED, name: 'Ganga Devi' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { name: 'Ganga Devi' }, 'account:a')).toBe('invalidated');
    expect(lastWrite()).toMatchObject({ status: 'pending', signing: { kind: 'clear' }, reviewFields: ['name'] });
  });

  it('only hashes fields in the change: an unsent field is left alone', async () => {
    const state = { ...VERIFIED, name: 'Changed without being sent' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { trade: '' }, 'account:a')).toBe('none');
  });

  it('a cleared optional field loses its entry and is not asked to be checked', async () => {
    const state = { ...VERIFIED, email: '' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { email: '' }, 'account:a')).toBe('flagged');
    const w = lastWrite();
    expect(w.attributes.email).toBeUndefined();
    expect(w).toMatchObject({ status: 'active', reviewFields: [] });
  });

  it('a cleared required field sends the profile to pending', async () => {
    const state = { ...VERIFIED, name: '' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { name: '' }, 'account:a')).toBe('invalidated');
    expect(lastWrite().attributes.name).toBeUndefined();
  });

  it('a required field hidden by the change loses its tick but keeps the profile Verified', async () => {
    const state = { ...VERIFIED, work: 'Fresher' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { work: 'Fresher' }, 'account:a')).toBe('flagged');
    const w = lastWrite();
    expect(w.attributes.years).toBeUndefined();
    expect(w).toMatchObject({ status: 'active', signing: { kind: 'keep' } });
  });

  it('a required field newly shown by the change, still empty, does not make the profile Pending', async () => {
    const fresher = { name: 'Ganga', email: 'ganga@example.com', work: 'Fresher' };
    store.row = rowFor(fresher);
    const state = { ...fresher, work: 'Worked before' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { work: 'Worked before' }, 'account:a')).toBe('none');
    expect(store.writes).toHaveLength(0);
  });

  it('a field with no entry that gets a value asks for a check', async () => {
    const state = { ...VERIFIED, trade: 'Mason' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { trade: 'Mason' }, 'account:a')).toBe('flagged');
    expect(lastWrite()).toMatchObject({ status: 'active', reviewFields: ['trade'] });
  });

  it('a pending row stays pending and is never signed', async () => {
    store.row = rowFor(VERIFIED, { status: 'pending' });
    const state = { ...VERIFIED, email: 'new@example.com' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { email: 'new@example.com' }, 'account:a')).toBe('flagged');
    expect(lastWrite()).toMatchObject({ status: 'pending', signing: { kind: 'keep' } });
  });

  it('still invalidates a required edit after verification is switched off', async () => {
    vi.mocked(records.settingsFor).mockResolvedValueOnce(null);
    const state = { ...VERIFIED, name: 'Ganga Devi' };
    expect(await applyVerificationEditCheck(tx, ITEM, state, { name: 'Ganga Devi' }, 'account:a')).toBe('invalidated');
  });
});

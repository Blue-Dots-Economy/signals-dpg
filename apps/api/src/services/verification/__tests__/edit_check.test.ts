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

vi.mock('@/config', () => ({ verificationConfig: { hash_key: KEY } }));
vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('../records.js', () => ({
  settingsFor: vi.fn(async () => SETTINGS),
  itemSchemaProperties: vi.fn(async () => PROPERTIES),
  itemKeyMatch: vi.fn(() => undefined),
}));

const { applyVerificationEditCheck } = await import('../edit_check.js');
const records = await import('../records.js');
const { computeVerificationFields } = await import('../hashing.js');

const KEY_OF_ITEM = { network: 'blue_dot', domain: 'seeker', itemType: 'profile', itemId: 'item-1' };
const SIGNED_STATE = { name: 'Ganga', email: 'ganga@example.com' };

function signedAttributes(state: Record<string, unknown>) {
  return computeVerificationFields({ state, properties: PROPERTIES, fields: SETTINGS.fields, key: KEY, normalisationVersion: 1 }).attributes;
}

function fakeTx(signedState: Record<string, unknown> = SIGNED_STATE, fieldsToCheckAgain: string[] = []) {
  const active = { recordId: 'rec-1', attributes: signedAttributes(signedState), fieldsToCheckAgain, normalisationVersion: 1 };
  const updates: Array<Record<string, unknown>> = [];
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [active] }) }) }),
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { updates.push(values); } }) }),
  };
  return { tx, updates };
}

describe('applyVerificationEditCheck', () => {
  beforeEach(() => vi.clearAllMocks());

  it('drops the tick of a cleared optional field without asking for a check', async () => {
    const { tx, updates } = fakeTx();
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Ganga', email: '' }, 'account:test');
    expect(result).toBe('none');
    expect(updates).toEqual([]);
  });

  it('asks for a check when a signed optional field changes', async () => {
    const { tx, updates } = fakeTx();
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Ganga', email: 'g@example.com' }, 'account:test');
    expect(result).toBe('flagged');
    expect(updates[0]).toMatchObject({ fieldsToCheckAgain: ['email'] });
  });

  it('asks for a check when a new optional field gets a value', async () => {
    const { tx } = fakeTx();
    expect(await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { ...SIGNED_STATE, trade: 'Welding' }, 'account:test')).toBe('flagged');
  });

  describe('with verification switched off for the domain', () => {
    beforeEach(() => vi.mocked(records.settingsFor).mockResolvedValue(null));

    it('still invalidates the record when a signed required field changes', async () => {
      const { tx, updates } = fakeTx();
      const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Gangamma', email: 'ganga@example.com' }, 'account:test');
      expect(result).toBe('invalidated');
      expect(updates[0]).toMatchObject({ recordStatus: 'invalid', changedFields: ['name'], updatedBy: 'account:test', version: expect.anything() });
      expect(updates[1]).toEqual({ verification_status: 'pending', updated_by: 'account:test', version: expect.anything() });
    });

    it('still asks for a check when a signed optional field changes', async () => {
      const { tx, updates } = fakeTx();
      expect(await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Ganga', email: 'g@example.com' }, 'account:test')).toBe('flagged');
      expect(updates[0]).toMatchObject({ fieldsToCheckAgain: ['email'] });
    });

    it('does not flag a field the record never signed', async () => {
      const { tx, updates } = fakeTx();
      expect(await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { ...SIGNED_STATE, trade: 'Welding' }, 'account:test')).toBe('none');
      expect(updates).toEqual([]);
    });
  });

  it('invalidates the record when a required field changes', async () => {
    const { tx, updates } = fakeTx();
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Gangamma', email: 'ganga@example.com' }, 'account:test');
    expect(result).toBe('invalidated');
    expect(updates[0]).toMatchObject({ recordStatus: 'invalid', changedFields: ['name'], updatedBy: 'account:test', version: expect.anything() });
    expect(updates[1]).toEqual({ verification_status: 'pending', updated_by: 'account:test', version: expect.anything() });
  });

  it('keeps the record when a signed required field becomes hidden', async () => {
    const worked = { ...SIGNED_STATE, work: 'Worked before', years: '2 Years' };
    const { tx, updates } = fakeTx(worked);
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { ...worked, work: 'Fresher' }, 'account:test');
    expect(result).toBe('none');
    expect(updates).toEqual([]);
  });

  it('drops a field waiting to be checked once it becomes hidden', async () => {
    const worked = { ...SIGNED_STATE, work: 'Worked before', years: '2 Years' };
    const { tx, updates } = fakeTx(SIGNED_STATE, ['years']);
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { ...worked, work: 'Fresher' }, 'account:test');
    expect(result).toBe('flagged');
    expect(updates[0]).toMatchObject({ fieldsToCheckAgain: [] });
  });

  it('still invalidates the record when a visible signed required field is emptied', async () => {
    const worked = { ...SIGNED_STATE, work: 'Worked before', years: '2 Years' };
    const { tx, updates } = fakeTx(worked);
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { ...worked, years: '' }, 'account:test');
    expect(result).toBe('invalidated');
    expect(updates[0]).toMatchObject({ changedFields: ['years'] });
  });
});

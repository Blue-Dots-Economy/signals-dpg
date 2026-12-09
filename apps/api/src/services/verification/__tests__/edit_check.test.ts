import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = Buffer.alloc(32, 7).toString('base64');
const PROPERTIES = { name: { type: 'string' }, email: { type: 'string', format: 'email' }, trade: { type: 'string' } };

vi.mock('@/config', () => ({ verificationConfig: { hash_key: KEY } }));
vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('../records.js', () => ({
  settingsFor: vi.fn(async () => ({
    enabled: true,
    level: 'verification',
    bulk_upload_confirmation: 'mandatory',
    fields: { required: ['name'], optional: ['email', 'trade'] },
  })),
  itemSchemaProperties: vi.fn(async () => PROPERTIES),
  itemKeyMatch: vi.fn(() => undefined),
}));

const { applyVerificationEditCheck } = await import('../edit_check.js');
const { computeVerificationFields } = await import('../hashing.js');

const KEY_OF_ITEM = { network: 'blue_dot', domain: 'seeker', itemType: 'profile', itemId: 'item-1' };
const SIGNED_STATE = { name: 'Ganga', email: 'ganga@example.com' };

function signedAttributes() {
  return computeVerificationFields({
    state: SIGNED_STATE,
    properties: PROPERTIES,
    settings: { enabled: true, level: 'verification', bulk_upload_confirmation: 'mandatory', fields: { required: ['name'], optional: ['email', 'trade'] } },
    key: KEY,
    normalisationVersion: 1,
  }).attributes;
}

function fakeTx() {
  const active = { recordId: 'rec-1', attributes: signedAttributes(), fieldsToCheckAgain: [] as string[], normalisationVersion: 1 };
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
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Ganga', email: '' });
    expect(result).toBe('none');
    expect(updates).toEqual([]);
  });

  it('asks for a check when a signed optional field changes', async () => {
    const { tx, updates } = fakeTx();
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Ganga', email: 'g@example.com' });
    expect(result).toBe('flagged');
    expect(updates[0]).toMatchObject({ fieldsToCheckAgain: ['email'] });
  });

  it('asks for a check when a new optional field gets a value', async () => {
    const { tx } = fakeTx();
    expect(await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { ...SIGNED_STATE, trade: 'Welding' })).toBe('flagged');
  });

  it('invalidates the record when a required field changes', async () => {
    const { tx, updates } = fakeTx();
    const result = await applyVerificationEditCheck(tx as never, KEY_OF_ITEM, { name: 'Gangamma', email: 'ganga@example.com' });
    expect(result).toBe('invalidated');
    expect(updates[0]).toMatchObject({ recordStatus: 'invalid', changedFields: ['name'] });
    expect(updates[1]).toEqual({ verification_status: 'pending' });
  });
});

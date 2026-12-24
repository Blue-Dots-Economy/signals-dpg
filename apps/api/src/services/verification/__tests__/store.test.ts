import { describe, expect, it, vi } from 'vitest';

vi.mock('@/config', () => ({ verificationConfig: { normalisation_version: 1, hash_key_version: 1 } }));
vi.mock('../records.js', () => ({ itemKeyMatch: vi.fn(() => undefined) }));

const { writeVerification } = await import('../store.js');

const KEY = { network: 'blue_dot', domain: 'seeker', itemType: 'profile', itemId: 'item-1' };
const ENTRY = { hash: 'h', required: false, valid: true, verified_by: 'org-1', verified_at: '2026-12-24T00:00:00.000Z' };

function fakeTx() {
  const sets: Array<Record<string, unknown>> = [];
  const tx = {
    update: () => ({
      set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: () => ({ returning: async () => [{ ...values, id: 'row-1' }], then: (r: (v: unknown) => unknown) => r(undefined) }) };
      },
    }),
  };
  return { tx, sets };
}

describe('writeVerification', () => {
  it('a row going pending empties every signing column with the record, and keeps the per-field ticks', async () => {
    const { tx, sets } = fakeTx();
    const existing = { id: 'row-1' } as never;
    await writeVerification(tx as never, {
      key: KEY,
      existing,
      attributes: { email: ENTRY },
      reviewFields: ['name'],
      status: 'pending',
      signing: { kind: 'clear' },
      actor: 'account:a',
      bumpItem: false,
    });
    expect(sets[0]).toMatchObject({
      recordId: 'row-1',
      recordStatus: 'pending',
      signedRecord: null,
      issuerOrgId: null,
      issuerDid: null,
      issuerName: null,
      verifiedBy: null,
      source: null,
      uploadId: null,
      issuedAt: null,
      signatureCheckedAt: null,
      attributes: { email: ENTRY },
      needsReview: true,
      fieldsToCheckAgain: [],
    });
    expect(sets[1]).toEqual({ verification_status: 'pending', verified_fields: ['email'] });
  });

  it('keep leaves the signing columns alone', async () => {
    const { tx, sets } = fakeTx();
    await writeVerification(tx as never, {
      key: KEY,
      existing: { id: 'row-1' } as never,
      attributes: { email: ENTRY },
      reviewFields: ['name'],
      status: 'active',
      signing: { kind: 'keep' },
      actor: 'account:a',
      bumpItem: false,
    });
    expect(sets[0]).not.toHaveProperty('signedRecord');
    expect(sets[0]).not.toHaveProperty('issuerOrgId');
    expect(sets[0]).toMatchObject({ recordStatus: 'active', fieldsToCheckAgain: ['name'] });
  });
});

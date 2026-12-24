import { describe, it, expect, beforeEach, vi } from 'vitest';

const resolveConsentVersion = vi.fn();
const hasAcceptedTermsAndPrivacy = vi.fn();
const hasAcceptedProfileConsent = vi.fn();
const promoteItemOnProfileConsent = vi.fn();
const latestConsent = vi.fn();

vi.mock('@/services/consent_version', () => ({
  resolveConsentVersion: (...a: unknown[]) => resolveConsentVersion(...a),
}));
vi.mock('@/services/consent_acceptance', () => ({
  hasAcceptedTermsAndPrivacy: (...a: unknown[]) => hasAcceptedTermsAndPrivacy(...a),
  hasAcceptedProfileConsent: (...a: unknown[]) => hasAcceptedProfileConsent(...a),
}));
vi.mock('@/services/item_service', () => ({
  promoteItemOnProfileConsent: (...a: unknown[]) => promoteItemOnProfileConsent(...a),
}));
// The ledger writes through `tx.insert(...).values(row)` so the fakes below see every row.
vi.mock('@/services/consent/ledger', () => ({
  latestConsent: (...a: unknown[]) => latestConsent(...a),
  recordConsent: async (
    tx: { insert: (t: string) => { values: (r: unknown) => Promise<unknown> } },
    rows: unknown[],
  ) => {
    for (const row of rows) await tx.insert('consent_record').values(row);
    return rows;
  },
}));
vi.mock('@dpg/database', () => ({ items: { __table: 'items' } }));

import { acceptsUserLevelConsent, recordParticipantConsent } from '@/services/participant_consent';

// helper to build a tx whose select().from().where().orderBy() resolves to `draftRows`
function makeSelectTx(draftRows: Array<Record<string, unknown>>) {
  const orderBy = vi.fn(async (..._a: unknown[]) => draftRows);
  return {
    orderBy,
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ orderBy })),
      })),
    })),
  };
}

type InsertedRow = Record<string, unknown>;

function makeTx() {
  const inserted: InsertedRow[] = [];
  const tx = {
    insert: vi.fn(() => ({
      values: vi.fn(async (row: InsertedRow) => {
        inserted.push(row);
      }),
    })),
  };
  return { tx, inserted };
}

describe('recordParticipantConsent', () => {
  beforeEach(() => {
    resolveConsentVersion.mockReset();
    hasAcceptedTermsAndPrivacy.mockReset();
    hasAcceptedProfileConsent.mockReset();
    promoteItemOnProfileConsent.mockReset();
    latestConsent.mockReset();
    latestConsent.mockResolvedValue(null);
    resolveConsentVersion.mockResolvedValue(1);
    hasAcceptedTermsAndPrivacy.mockResolvedValue(true);
    hasAcceptedProfileConsent.mockResolvedValue(false);
    promoteItemOnProfileConsent.mockResolvedValue({ promoted: true, blockedByLiveLimit: false });
  });

  it('returns zero when compliance is absent', async () => {
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      userId: 'u1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res).toEqual({ recorded: 0, promoted: false, blockedByLiveLimit: false });
    expect(inserted).toHaveLength(0);
  });

  it('records terms + privacy as user-level rows with source=signup and metadata', async () => {
    const { tx, inserted } = makeTx();
    const acceptedAt = new Date('2026-07-22T00:00:00.000Z');
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
      ],
      userId: 'u1', network: 'blue_dot', channel: 'voice', acceptedAt,
    });
    expect(res.recorded).toBe(2);
    expect(inserted).toHaveLength(2);
    expect(inserted[0]).toMatchObject({
      level: 'user', consentCategory: 'terms', userId: 'u1', network: 'blue_dot',
      documentVersion: 1, source: 'signup', acceptedAt,
      metadata: { channel: 'voice', via: 'admin_participant', key: 'user_terms' },
    });
    expect(inserted[1]).toMatchObject({ consentCategory: 'privacy', source: 'signup' });
  });

  it('skips value:false and unknown keys', async () => {
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [
        { key: 'user_terms', value: false },
        { key: 'something_else', value: true },
      ],
      userId: 'u1', network: 'blue_dot', channel: 'bulk', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(0);
    expect(inserted).toHaveLength(0);
  });

  it('skips a category whose version is unconfigured', async () => {
    resolveConsentVersion.mockResolvedValue(null);
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [{ key: 'user_terms', value: true }],
      userId: 'u1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(0);
    expect(inserted).toHaveLength(0);
  });

  it('does not promote when profile_creation version is unconfigured and nothing was recorded', async () => {
    resolveConsentVersion.mockResolvedValue(null);
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [{ key: 'profile_creation', value: true }],
      userId: 'u1', itemId: 'item-1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(0);
    expect(res.promoted).toBe(false);
    expect(promoteItemOnProfileConsent).not.toHaveBeenCalled();
    expect(inserted.find((r) => r.consentCategory === 'profile_creation')).toBeUndefined();
  });

  it('records profile_creation and promotes when prerequisites met and item present', async () => {
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
        { key: 'profile_creation', value: true },
      ],
      userId: 'u1', itemId: 'item-1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(3);
    expect(res.promoted).toBe(true);
    expect(promoteItemOnProfileConsent).toHaveBeenCalledWith(tx, 'item-1', 'account:test');
    const profileRow = inserted.find((r) => r.consentCategory === 'profile_creation');
    expect(profileRow).toMatchObject({
      level: 'item', itemId: 'item-1', source: 'profile',
      metadata: { channel: 'voice', via: 'admin_participant', key: 'profile_creation' },
    });
  });

  it('skips profile_creation when no item is present', async () => {
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
        { key: 'profile_creation', value: true },
      ],
      userId: 'u1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(2);
    expect(res.promoted).toBe(false);
    expect(promoteItemOnProfileConsent).not.toHaveBeenCalled();
    expect(inserted.find((r) => r.consentCategory === 'profile_creation')).toBeUndefined();
  });

  it('skips profile_creation when terms/privacy prerequisite is missing', async () => {
    hasAcceptedTermsAndPrivacy.mockResolvedValue(false);
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [{ key: 'profile_creation', value: true }],
      userId: 'u1', itemId: 'item-1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(0);
    expect(res.promoted).toBe(false);
    expect(promoteItemOnProfileConsent).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(0);
  });

  it('does not re-insert profile_creation when already recorded but still promotes', async () => {
    latestConsent.mockImplementation(async (_tx: unknown, key: { category: string }) =>
      key.category === 'profile_creation' ? { decision: 'given', documentVersion: 1, brand: null } : null,
    );
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [{ key: 'profile_creation', value: true }],
      userId: 'u1', itemId: 'item-1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(0);
    expect(res.promoted).toBe(true);
    expect(inserted.find((r) => r.consentCategory === 'profile_creation')).toBeUndefined();
    expect(promoteItemOnProfileConsent).toHaveBeenCalledWith(tx, 'item-1', 'account:test');
  });

  it('records profile_creation again after a version bump or a withdrawal (#1061)', async () => {
    for (const latest of [
      { decision: 'given', documentVersion: 1, brand: null },
      { decision: 'withdrawn', documentVersion: 2, brand: null },
    ]) {
      resolveConsentVersion.mockResolvedValue(2);
      latestConsent.mockImplementation(async (_tx: unknown, key: { category: string }) =>
        key.category === 'profile_creation' ? latest : null,
      );
      const { tx, inserted } = makeTx();
      const res = await recordParticipantConsent(tx as never, {
        actor: 'account:test',
        ledger: { actor: 'account:test' },
        compliance: [{ key: 'profile_creation', value: true }],
        userId: 'u1', itemId: 'item-1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
      });
      expect(res.recorded).toBe(1);
      expect(inserted[0]).toMatchObject({ consentCategory: 'profile_creation', documentVersion: 2 });
    }
  });

  it('reports promoted:false when the item does not go live (e.g. minor gate)', async () => {
    promoteItemOnProfileConsent.mockResolvedValue({ promoted: false, blockedByLiveLimit: false });
    const { tx } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
        { key: 'profile_creation', value: true },
      ],
      userId: 'u1', itemId: 'item-1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.promoted).toBe(false);
  });

  it('skips a user-level insert whose latest row is given at the current version', async () => {
    resolveConsentVersion.mockResolvedValue(1);
    latestConsent.mockImplementation(async (_tx: unknown, key: { category: string }) =>
      key.category === 'terms' ? { decision: 'given', documentVersion: 1 } : null,
    );
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
      ],
      userId: 'u1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(1); // terms deduped, privacy inserted
    expect(inserted.map((r) => r.consentCategory)).toEqual(['privacy']);
    expect(latestConsent).toHaveBeenCalledWith(tx, {
      accountId: 'u1', itemId: null, network: 'blue_dot', category: 'terms',
    });
  });

  it('records again when the latest row is a withdrawal or an older version', async () => {
    resolveConsentVersion.mockResolvedValue(2);
    latestConsent.mockImplementation(async (_tx: unknown, key: { category: string }) =>
      key.category === 'terms'
        ? { decision: 'withdrawn', documentVersion: 2 }
        : { decision: 'given', documentVersion: 1 },
    );
    const { tx, inserted } = makeTx();
    const res = await recordParticipantConsent(tx as never, {
      actor: 'account:test',
      ledger: { actor: 'account:test' },
      compliance: [
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
      ],
      userId: 'u1', network: 'blue_dot', channel: 'voice', acceptedAt: new Date(),
    });
    expect(res.recorded).toBe(2);
    expect(inserted.map((r) => r.documentVersion)).toEqual([2, 2]);
  });

  it('promoteEligibleDraftsForUser promotes only drafts that have profile_creation consent', async () => {
    hasAcceptedProfileConsent.mockImplementation(async (_tx: unknown, itemId: string) => itemId === 'has-consent');
    promoteItemOnProfileConsent.mockResolvedValue({ promoted: true, blockedByLiveLimit: false });
    const tx = makeSelectTx([{ item_id: 'has-consent' }, { item_id: 'no-consent' }]);
    const { promoteEligibleDraftsForUser } = await import('@/services/participant_consent');
    const { promoted } = await promoteEligibleDraftsForUser(tx as never, 'u1', 'account:test');
    expect(promoted).toHaveLength(1);
    expect(promoteItemOnProfileConsent).toHaveBeenCalledWith(tx, 'has-consent', 'account:test');
    expect(promoteItemOnProfileConsent).not.toHaveBeenCalledWith(tx, 'no-consent');
  });

  // #557: the caller has to publish an item event for each promoted draft so
  // signals-search re-indexes it, and it cannot do that from a count — these
  // promotions are collateral (an age write can unblock several profiles at once),
  // so the caller doesn't otherwise know which items moved.
  it('promoteEligibleDraftsForUser returns the full key of every item it promoted', async () => {
    hasAcceptedProfileConsent.mockResolvedValue(true);
    promoteItemOnProfileConsent.mockImplementation(async (_tx: unknown, itemId: string) => ({
      promoted: itemId === 'promoted',
      blockedByLiveLimit: false,
    }));
    const tx = makeSelectTx([
      { item_id: 'promoted', item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0' },
      { item_id: 'blocked', item_network: 'blue_dot', item_domain: 'provider', item_type: 'profile_1.0' },
    ]);
    const { promoteEligibleDraftsForUser } = await import('@/services/participant_consent');

    const { promoted } = await promoteEligibleDraftsForUser(tx as never, 'u1', 'account:test');

    // Only the item that actually flipped to live, with the columns publishItemEvent needs.
    expect(promoted).toEqual([
      {
        item_network: 'blue_dot',
        item_domain: 'seeker',
        item_type: 'profile_1.0',
        item_id: 'promoted',
      },
    ]);
  });

  it('promoteEligibleDraftsForUser sweeps newest first and reports the drafts the live limit blocked', async () => {
    hasAcceptedProfileConsent.mockResolvedValue(true);
    promoteItemOnProfileConsent.mockImplementation(async (_tx: unknown, itemId: string) => ({
      promoted: itemId === 'newest',
      blockedByLiveLimit: itemId === 'older',
    }));
    const tx = makeSelectTx([
      { item_id: 'newest', item_network: 'blue_dot', item_domain: 'provider', item_type: 'profile_1.0' },
      { item_id: 'older', item_network: 'blue_dot', item_domain: 'provider', item_type: 'profile_1.0' },
    ]);
    const { promoteEligibleDraftsForUser } = await import('@/services/participant_consent');

    const res = await promoteEligibleDraftsForUser(tx as never, 'u1', 'account:test');

    expect(tx.orderBy).toHaveBeenCalledTimes(1);
    expect(tx.orderBy.mock.calls[0]).toHaveLength(2); // created_at DESC, item_id DESC
    expect(res.promoted.map((k) => k.item_id)).toEqual(['newest']);
    expect(res.blockedItemIds).toEqual(['older']);
  });
});

describe('acceptsUserLevelConsent', () => {
  it('is true only for an accepted user-level key', () => {
    expect(acceptsUserLevelConsent(undefined)).toBe(false);
    expect(acceptsUserLevelConsent([{ key: 'profile_creation', value: true }])).toBe(false);
    expect(acceptsUserLevelConsent([{ key: 'user_terms', value: false }])).toBe(false);
    expect(acceptsUserLevelConsent([{ key: 'user_privacy', value: true }])).toBe(true);
  });

  it('does not treat inherited object keys as user-level', () => {
    expect(acceptsUserLevelConsent([{ key: 'constructor', value: true }])).toBe(false);
    expect(acceptsUserLevelConsent([{ key: 'toString', value: true }])).toBe(false);
  });
});

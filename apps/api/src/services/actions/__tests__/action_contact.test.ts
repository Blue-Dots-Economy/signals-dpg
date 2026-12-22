import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

// Cases carried over from the removed GET /action/{id}/contact-details suite
// (signals-dpg#1105); the reveal now runs through `GET /actions/{id}?reveal=contact`.
const fetchLocalItems = vi.fn();
const fetchLocalItemSnapshot = vi.fn();
const getNetworkConfigById = vi.fn();
const getInteractionPiiRevealStatuses = vi.fn();

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/config', () => ({ getCurrentApiBaseUrl: () => 'http://here.local' }));
vi.mock('@/network_configs', () => ({ getNetworkConfigById: (...a: unknown[]) => getNetworkConfigById(...a) }));
vi.mock('@/utils/item_fetch_runtime', () => ({ fetchLocalItems: (...a: unknown[]) => fetchLocalItems(...a) }));
vi.mock('@/utils/action_event_runtime', () => ({
  fetchLocalItemSnapshot: (...a: unknown[]) => fetchLocalItemSnapshot(...a),
}));
vi.mock('@dpg/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/schemas')>()),
  getInteractionPiiRevealStatuses: (...a: unknown[]) => getInteractionPiiRevealStatuses(...a),
}));

const { resolveActionContact, normalizeDates } = await import('../action_contact');

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;

const action = (over: Record<string, unknown> = {}) =>
  ({
    action_id: 'act-1',
    action_type: 'apply',
    action_status: 'accepted',
    source_item_network: 'n',
    source_item_domain: 'seeker',
    source_item_type: 'profile',
    source_item_id: 'src-1',
    source_item_instance_url: 'http://here.local',
    source_item_owner: 'seeker-1',
    target_item_network: 'n',
    target_item_domain: 'provider',
    target_item_type: 'job',
    target_item_id: 'tgt-1',
    target_item_instance_url: 'http://here.local',
    target_item_owner: 'provider-1',
    ...over,
  }) as never;

const item = (over: Record<string, unknown> = {}) => ({ item_id: 'x', lifecycle_status: 'live', created_by: 'c', ...over });

beforeEach(() => {
  vi.clearAllMocks();
  getNetworkConfigById.mockResolvedValue({});
  getInteractionPiiRevealStatuses.mockReturnValue(['accepted']);
  fetchLocalItemSnapshot.mockResolvedValue({ lifecycle_status: 'live' });
  fetchLocalItems.mockImplementation(async (f: { item_id: string; include_private?: boolean }) => ({
    items: [item({ item_id: f.item_id, revealed: Boolean(f.include_private) })],
  }));
});

describe('resolveActionContact', () => {
  it('the source owner sees the target item, revealed, with an audit row owned by the target', async () => {
    const out = await resolveActionContact(action(), 'source', 'seeker-1', log);
    expect(out).toMatchObject({ kind: 'revealed', item: { item_id: 'tgt-1' } });
    expect(out.kind === 'revealed' && out.audit).toEqual({
      actionId: 'act-1',
      viewerUserId: 'seeker-1',
      revealedItemId: 'tgt-1',
      revealedItemOwner: 'provider-1',
      revealedActionType: 'apply',
      revealedActionStatusAtView: 'accepted',
    });
  });

  it('the target owner sees the source item', async () => {
    const out = await resolveActionContact(action(), 'target', 'provider-1', log);
    expect(out).toMatchObject({ kind: 'revealed', item: { item_id: 'src-1' } });
  });

  it('cross_instance when the counterparty lives elsewhere, without any lookup', async () => {
    const out = await resolveActionContact(action({ target_item_instance_url: 'http://far.local' }), 'source', 'seeker-1', log);
    expect(out).toEqual({ kind: 'cross_instance' });
    expect(fetchLocalItems).not.toHaveBeenCalled();
  });

  it('other_missing when the local lookup misses', async () => {
    fetchLocalItems.mockResolvedValue({ items: [] });
    expect(await resolveActionContact(action(), 'source', 'seeker-1', log)).toEqual({ kind: 'other_missing' });
  });

  it('retired counterparty: its masked view, before the reveal-status gate', async () => {
    fetchLocalItems.mockResolvedValue({ items: [item({ lifecycle_status: 'retired' })] });
    const out = await resolveActionContact(action({ action_status: 'cancelled' }), 'source', 'seeker-1', log);
    expect(out.kind).toBe('retired');
    expect(getNetworkConfigById).not.toHaveBeenCalled();
  });

  it('interaction_unresolved (logged) when the config cannot be read', async () => {
    getNetworkConfigById.mockRejectedValue(new Error('no config'));
    expect(await resolveActionContact(action(), 'source', 'seeker-1', log)).toEqual({ kind: 'interaction_unresolved' });
    expect(log.error).toHaveBeenCalled();
  });

  it('not_revealable at a status the interaction does not reveal at', async () => {
    expect(await resolveActionContact(action({ action_status: 'created' }), 'source', 'seeker-1', log)).toEqual({
      kind: 'not_revealable',
    });
  });

  it("masked (self) when the viewer's own profile is not live (#273)", async () => {
    fetchLocalItemSnapshot.mockResolvedValue({ lifecycle_status: 'paused' });
    expect(await resolveActionContact(action(), 'source', 'seeker-1', log)).toMatchObject({ kind: 'masked', reason: 'self' });
  });

  it("masked (other) when the counterparty's profile is not live (#273)", async () => {
    fetchLocalItems.mockResolvedValue({ items: [item({ lifecycle_status: 'paused' })] });
    expect(await resolveActionContact(action(), 'source', 'seeker-1', log)).toMatchObject({ kind: 'masked', reason: 'other' });
  });

  it("treats a viewer item that is not local as live", async () => {
    fetchLocalItemSnapshot.mockResolvedValue(null);
    expect((await resolveActionContact(action(), 'source', 'seeker-1', log)).kind).toBe('revealed');
  });

  it('falls back to the item creator when the action row carries no owner', async () => {
    const out = await resolveActionContact(action({ target_item_owner: '' }), 'source', 'seeker-1', log);
    expect(out.kind === 'revealed' && out.audit?.revealedItemOwner).toBe('c');
  });

  it('skips the audit row (never an empty owner) when the revealed item has no owner', async () => {
    fetchLocalItems.mockImplementation(async () => ({ items: [item({ created_by: '' })] }));
    const out = await resolveActionContact(action({ target_item_owner: null }), 'source', 'seeker-1', log);
    expect(out).toMatchObject({ kind: 'revealed', audit: null });
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'pii_reveal_audit row skipped: the revealed item has no owner');
  });
});

describe('normalizeDates', () => {
  it('turns string timestamps into Dates and keeps Dates', () => {
    const d = new Date('2026-01-01T00:00:00Z');
    const out = normalizeDates({ created_at: '2026-01-02T00:00:00Z', updated_at: d });
    expect(out.created_at).toEqual(new Date('2026-01-02T00:00:00Z'));
    expect(out.updated_at).toBe(d);
  });
});

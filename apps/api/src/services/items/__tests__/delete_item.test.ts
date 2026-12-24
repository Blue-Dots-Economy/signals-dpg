import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const publishItemEvent = vi.fn();
const invalidateItemFetchCache = vi.fn();
const invalidateActiveVerification = vi.fn();
const removeProfileContacts = vi.fn();
let lockedRow: { lifecycle_status: string; version: number } | undefined;
let deletedRows: Array<Record<string, string>>;
const forUpdate = vi.fn();
const deleteCall = vi.fn();

const tx = {
  select: () => ({ from: () => ({ where: () => ({ for: (m: string) => (forUpdate(m), Promise.resolve(lockedRow ? [lockedRow] : [])) }) }) }),
  delete: () => ({ where: () => ({ returning: async () => (deleteCall(), deletedRows) }) }),
};
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) },
}));
vi.mock('@/utils/publish_item_event', () => ({ publishItemEvent: (...a: unknown[]) => publishItemEvent(...a) }));
vi.mock('@/utils/item_fetch_cache_invalidate', () => ({
  invalidateItemFetchCache: (...a: unknown[]) => invalidateItemFetchCache(...a),
}));
vi.mock('@/services/verification/edit_check', () => ({
  invalidateActiveVerification: (...a: unknown[]) => invalidateActiveVerification(...a),
}));
vi.mock('@/services/items/profile_contacts', () => ({
  removeProfileContacts: (...a: unknown[]) => removeProfileContacts(...a),
}));

const { deleteItem } = await import('../delete_item');

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
const gone = { item_id: 'i1', item_network: 'n', item_domain: 'd', item_type: 't' };

describe('deleteItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lockedRow = { lifecycle_status: 'draft', version: 2 };
    deletedRows = [gone];
    invalidateItemFetchCache.mockResolvedValue(undefined);
  });

  it('locks the row, drops its contacts, deletes it, then publishes and sweeps', async () => {
    await expect(deleteItem({ itemId: 'i1', ownerId: 'o', actor: 'account:o', log })).resolves.toBe('deleted');
    expect(forUpdate).toHaveBeenCalledWith('update');
    expect(removeProfileContacts).toHaveBeenCalledWith(tx, 'i1');
    expect(invalidateActiveVerification).toHaveBeenCalledWith(tx, 'i1', 'deleted', 'account:o');
    expect(publishItemEvent).toHaveBeenCalledWith({ ...gone, op: 'delete' }, log);
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('n', 'd');
  });

  it('refuses a stale version without deleting', async () => {
    await expect(deleteItem({ itemId: 'i1', expectedVersion: 1, actor: 'a', log })).resolves.toBe('version_mismatch');
    expect(deleteCall).not.toHaveBeenCalled();
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('refuses a live item when only drafts may go', async () => {
    lockedRow = { lifecycle_status: 'live', version: 2 };
    await expect(deleteItem({ itemId: 'i1', draftOnly: true, actor: 'a', log })).resolves.toBe('not_draft');
    expect(removeProfileContacts).not.toHaveBeenCalled();
    expect(deleteCall).not.toHaveBeenCalled();
  });

  it('answers not_found for a missing or foreign row, with no side effects', async () => {
    lockedRow = undefined;
    deletedRows = [];
    await expect(deleteItem({ itemId: 'i1', ownerId: 'someone', actor: 'a', log })).resolves.toBe('not_found');
    expect(invalidateActiveVerification).not.toHaveBeenCalled();
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('a failed cache sweep never fails the delete', async () => {
    invalidateItemFetchCache.mockRejectedValue(new Error('redis down'));
    await expect(deleteItem({ itemId: 'i1', actor: 'a', log })).resolves.toBe('deleted');
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'cache invalidation after delete failed');
  });
});

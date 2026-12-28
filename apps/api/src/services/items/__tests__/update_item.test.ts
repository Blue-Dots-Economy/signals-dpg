import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const updateItemInternal = vi.fn();
const publishItemEvent = vi.fn();
const invalidateItemFetchCache = vi.fn();
const dispatchItemLifecycleNotification = vi.fn();

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/services/item_service', () => ({ updateItemInternal: (...a: unknown[]) => updateItemInternal(...a) }));
vi.mock('@/utils/publish_item_event', () => ({ publishItemEvent: (...a: unknown[]) => publishItemEvent(...a) }));
vi.mock('@/utils/item_fetch_cache_invalidate', () => ({
  invalidateItemFetchCache: (...a: unknown[]) => invalidateItemFetchCache(...a),
}));
vi.mock('@/notifications/notify_item_lifecycle', () => ({
  dispatchItemLifecycleNotification: (...a: unknown[]) => dispatchItemLifecycleNotification(...a),
}));

const { updateItem } = await import('../update_item');

const row = { item_id: 'i1', item_network: 'n', item_domain: 'd', item_type: 't', created_by: 'owner-1' };
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
const input = { itemId: 'i1', ownerId: 'owner-1', isAdmin: false, body: { item_state: {} }, actor: 'account:owner-1', log };
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('updateItem', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateItemFetchCache.mockResolvedValue(undefined);
    dispatchItemLifecycleNotification.mockResolvedValue(undefined);
  });

  it('passes owner, admin flag, actor and expected version to the write', async () => {
    updateItemInternal.mockResolvedValue({ row, changed: true, contactsAdded: [] });
    await updateItem({ ...input, expectedVersion: 3 });
    expect(updateItemInternal).toHaveBeenCalledWith({}, 'i1', 'owner-1', false, { item_state: {} }, {
      actor: 'account:owner-1',
      log,
      expectedVersion: 3,
    });
  });

  it('publishes an upsert, sweeps the caches and emails the owner after a change', async () => {
    updateItemInternal.mockResolvedValue({ row, changed: true, contactsAdded: [] });
    const result = await updateItem(input);
    await flush();
    expect(result.row).toBe(row);
    expect(publishItemEvent).toHaveBeenCalledWith(
      { item_network: 'n', item_domain: 'd', item_type: 't', item_id: 'i1', op: 'upsert' },
      log,
    );
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('n', 'd');
    expect(dispatchItemLifecycleNotification).toHaveBeenCalledWith(
      { op: 'update', ownerId: 'owner-1', itemId: 'i1', domain: 'd', network: 'n' },
      log,
    );
  });

  it('sends no email for a save that changed nothing', async () => {
    updateItemInternal.mockResolvedValue({ row, changed: false, contactsAdded: [] });
    await updateItem(input);
    await flush();
    expect(dispatchItemLifecycleNotification).not.toHaveBeenCalled();
  });

  it('a failed cache sweep or email never fails the update', async () => {
    updateItemInternal.mockResolvedValue({ row, changed: true, contactsAdded: [] });
    invalidateItemFetchCache.mockRejectedValue(new Error('redis down'));
    dispatchItemLifecycleNotification.mockRejectedValue(new Error('ns down'));
    await expect(updateItem(input)).resolves.toMatchObject({ changed: true, contactsAdded: [] });
    await flush();
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'cache invalidation after update failed');
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'item-lifecycle notify (update) failed');
  });

  it('lets a write error reach the caller without publishing', async () => {
    updateItemInternal.mockRejectedValue(new Error('ITEM_RETIRED'));
    await expect(updateItem(input)).rejects.toThrow('ITEM_RETIRED');
    expect(publishItemEvent).not.toHaveBeenCalled();
  });
});

import type { FastifyBaseLogger } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { items } from '@dpg/database';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { publishItemEvent } from '@/utils/publish_item_event';
import { invalidateActiveVerification } from '@/services/verification/edit_check';
import { removeProfileContacts } from '@/services/items/profile_contacts';

export type DeleteItemOutcome = 'deleted' | 'not_found' | 'not_draft' | 'version_mismatch';

/**
 * Hard-delete one item (`DELETE /item/:itemId` and `DELETE /items/{item_id}`).
 * `ownerId` limits it to that owner's row; leave it out only for a caller whose
 * access was checked before. `draftOnly` and `expectedVersion` are checked on
 * the locked row, so a concurrent go-live or edit is never deleted. After
 * commit it publishes the search delete and sweeps the fetch caches.
 */
export async function deleteItem(input: {
  itemId: string;
  ownerId?: string;
  draftOnly?: boolean;
  expectedVersion?: number;
  actor: string;
  log: FastifyBaseLogger;
}): Promise<DeleteItemOutcome> {
  const { itemId, log } = input;
  const filter =
    input.ownerId === undefined
      ? eq(items.item_id, itemId)
      : and(eq(items.item_id, itemId), eq(items.created_by, input.ownerId));

  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ lifecycle_status: items.lifecycle_status, version: items.version })
      .from(items)
      .where(filter)
      .for('update');
    if (row) {
      if (input.expectedVersion !== undefined && row.version !== input.expectedVersion) {
        return 'version_mismatch' as const;
      }
      if (input.draftOnly && row.lifecycle_status !== 'draft') return 'not_draft' as const;
      // Before the row goes: the item foreign key would drop the links on its
      // own and leave their contacts (encrypted personal data) orphaned.
      await removeProfileContacts(tx, itemId);
    }
    const deleted = await tx.delete(items).where(filter).returning({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
    });
    if (deleted.length > 0) await invalidateActiveVerification(tx, itemId, 'deleted', input.actor);
    return deleted[0] ?? ('not_found' as const);
  });

  if (typeof result === 'string') return result;

  // Best-effort: notify the search index this item is gone (op 'delete').
  // Never throws — a Redis outage must not fail the delete; the
  // signals-search reconciliation sweep is the backstop.
  await publishItemEvent({ ...result, op: 'delete' }, log);

  // The inter-instance read path caches `item-count` and `item-page` for up
  // to the domain's `minimum_cache_ttl_seconds`; without this sweep the
  // deleted row keeps showing on /network/item/fetch until the TTL expires.
  await invalidateItemFetchCache(result.item_network, result.item_domain).catch(
    (err) => log.warn({ err }, 'cache invalidation after delete failed'),
  );
  return 'deleted';
}

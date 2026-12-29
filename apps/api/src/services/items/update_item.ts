import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { publishItemEvent } from '@/utils/publish_item_event';
import { updateItemInternal, type UpdateItemServiceBody } from '@/services/item_service';
import { notifyAddedContacts } from '@/notifications/notify_added_contacts';
import { createNamedContactAccounts } from '@/services/items/named_contact_accounts';

/**
 * Edit one item (`PATCH /items/{item_id}`): the write, then
 * after commit the item event, the fetch-cache sweep and the owner's update
 * email. `ownerId` with `isAdmin: false` limits the write to that owner's row;
 * `isAdmin: true` is for a caller whose access was checked before.
 */
export async function updateItem(input: {
  itemId: string;
  ownerId: string;
  isAdmin: boolean;
  body: UpdateItemServiceBody;
  actor: string;
  log: FastifyBaseLogger;
  expectedVersion?: number;
}) {
  const { log } = input;
  // updateItemInternal opens its own short transaction for the lock and write.
  const result = await updateItemInternal(db, input.itemId, input.ownerId, input.isAdmin, input.body, {
    actor: input.actor,
    log,
    expectedVersion: input.expectedVersion,
  });
  const updated = result.row;

  await publishItemEvent(
    {
      item_network: updated.item_network,
      item_domain: updated.item_domain,
      item_type: updated.item_type,
      item_id: updated.item_id,
      op: 'upsert',
    },
    log,
  );

  await invalidateItemFetchCache(updated.item_network, updated.item_domain).catch(
    (err) => log.warn({ err }, 'cache invalidation after update failed'),
  );

  const named = {
    itemId: updated.item_id,
    network: updated.item_network,
    domain: updated.item_domain,
    contacts: result.contactsAdded,
  };
  await createNamedContactAccounts(named, log);
  notifyAddedContacts(named, log);

  // Owner-facing update email. Fire-and-forget after commit.
  // Lazy-imported to keep the notification chain out of the static graph.
  // A no-op save (e.g. re-saving a draft to retry the live limit) sends nothing.
  if (result.changed) {
    void import('@/notifications/notify_item_lifecycle')
      .then(({ dispatchItemLifecycleNotification }) =>
        dispatchItemLifecycleNotification(
          {
            op: 'update',
            ownerId: updated.created_by,
            itemId: updated.item_id,
            domain: updated.item_domain,
            network: updated.item_network,
          },
          log,
        ),
      )
      .catch((err) => log.warn({ err }, 'item-lifecycle notify (update) failed'));
  }

  return result;
}

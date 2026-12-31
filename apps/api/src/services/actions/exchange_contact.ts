import { and, desc, eq, sql } from 'drizzle-orm';
import { decryptPiiBlob, encryptPiiBlob, getPiiKey } from '@dpg/auth';
import { action_events, items } from '@dpg/database';
import { ExchangeContactSchema, type ExchangeContact } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { user } from '@api/db/postgres/schema/auth';
import { getNetworkConfigById } from '@/network_configs';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import {
  CANONICAL,
  resolveContact,
  resolveNameFallbackField,
  type ContactLog,
  type DomainConfigForName,
  type DomainContactContext,
} from '@/utils/contact_fields';

interface ItemKey {
  item_network: string;
  item_domain: string;
  item_type: string;
  item_id: string;
}

/**
 * The contact of the user who owns a local item (C116): the canonical keys of
 * the domain's `contact_fields` map, values only, keys with no value omitted.
 * Null when the item is missing or has no contact value at all.
 */
export async function itemContact(item: ItemKey, log: ContactLog): Promise<ExchangeContact | null> {
  const [row] = await db
    .select({
      item_state: items.item_state,
      item_private_state: items.item_private_state,
      user_name: user.name,
      user_email: user.email,
      user_phone: user.phoneNumber,
    })
    .from(items)
    .leftJoin(user, eq(user.id, items.created_by))
    .where(
      and(
        eq(items.item_network, item.item_network),
        eq(items.item_domain, item.item_domain),
        eq(items.item_type, item.item_type),
        eq(items.item_id, item.item_id),
      ),
    )
    .limit(1);
  if (!row) return null;

  const { mergedState } = decryptItemPrivate({
    item_state: row.item_state as Record<string, unknown>,
    item_private_state: row.item_private_state,
  });
  const resolved = resolveContact(
    mergedState,
    { name: row.user_name, email: row.user_email, phone: row.user_phone },
    [...CANONICAL],
    await domainContext(item),
    log,
  );
  const contact: ExchangeContact = {};
  for (const key of CANONICAL) {
    const value = resolved[key]?.value;
    if (value) contact[key] = value;
  }
  return Object.keys(contact).length > 0 ? contact : null;
}

async function domainContext(item: ItemKey): Promise<DomainContactContext> {
  const context: DomainContactContext = {
    network: item.item_network,
    domain: item.item_domain,
    itemType: item.item_type,
  };
  const config = await getNetworkConfigById(item.item_network);
  const domain = config.domains.find((entry) => entry.id === item.item_domain);
  const nameFallbackField = resolveNameFallbackField(domain as DomainConfigForName | undefined, item.item_type);
  return {
    ...context,
    contactFields: domain?.contact_fields,
    ...(nameFallbackField ? { nameFallbackField } : {}),
  };
}

/** The contact as stored at rest (C117): encrypted with this exchange's key. */
export function sealContact(contact: ExchangeContact): string {
  return encryptPiiBlob(JSON.stringify(contact), getPiiKey());
}

/** The newest contact stored on an event of the action, or null. */
export async function storedContact(actionId: string): Promise<ExchangeContact | null> {
  const [row] = await db
    .select({ blob: sql<string>`${action_events.event_payload} ->> 'exchange_contact'` })
    .from(action_events)
    .where(
      and(
        eq(action_events.action_id, actionId),
        sql`${action_events.event_payload} ->> 'exchange_contact' is not null`,
      ),
    )
    .orderBy(desc(action_events.update_count), desc(action_events.created_at))
    .limit(1);
  if (!row) return null;
  return ExchangeContactSchema.parse(JSON.parse(decryptPiiBlob(row.blob, getPiiKey())));
}

/**
 * Adds a contact to the event of the action's current status, whose status and
 * update count stay as they are. False when that event does not exist.
 */
export async function attachContactToEvent(
  row: { action_type: string; action_id: string; update_count: number },
  originInstanceDomain: string,
  contact: ExchangeContact,
): Promise<boolean> {
  const updated = await db
    .update(action_events)
    .set({
      event_payload: sql`${action_events.event_payload} || ${JSON.stringify({ exchange_contact: sealContact(contact) })}::jsonb`,
    })
    .where(
      and(
        eq(action_events.action_type, row.action_type),
        eq(action_events.action_id, row.action_id),
        eq(action_events.update_count, row.update_count),
        eq(action_events.origin_instance_domain, originInstanceDomain),
      ),
    )
    .returning({ event_id: action_events.event_id });
  return updated.length > 0;
}

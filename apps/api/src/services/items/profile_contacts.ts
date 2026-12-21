/**
 * Keeps `profile_contact` in step with the profile fields a domain declares in
 * `named_contacts` (#1047). Runs inside the caller's write transaction.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { items } from '@dpg/database';
import z, { getDomainNamedContacts, normalizeE164Phone, type NamedContact } from '@dpg/schemas';
import { profile_contact } from '@api/db/postgres/schema';
import { getNetworkConfigById } from '@/network_configs';
import { deleteContactIfOrphan, findOrCreateContact, readContact } from '@/services/accounts/account_store';
import type { Tx } from '@/services/db_types';

export interface PlannedContactLink {
  role: string;
  phone?: string;
  email?: string;
}

const emailSchema = z.email();

function namedPhone(value: unknown): string | null {
  return typeof value === 'string' ? normalizeE164Phone(value) : null;
}

function namedEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return emailSchema.safeParse(email).success ? email : null;
}

/**
 * The links the profile's fields ask for. Values are normalised; one that does
 * not normalise is dropped. An entry naming the owner's own phone or email is
 * dropped whole: the owner is not a named contact, and keeping its other value
 * would give the owner a second contact row.
 */
export function planContactLinks(
  entries: NamedContact[],
  state: Record<string, unknown>,
  owner: { phone?: string; email?: string },
): PlannedContactLink[] {
  const ownerPhone = owner.phone === undefined ? null : normalizeE164Phone(owner.phone);
  const ownerEmail = owner.email === undefined ? null : namedEmail(owner.email);
  const planned: PlannedContactLink[] = [];
  for (const entry of entries) {
    const phone = entry.phone === undefined ? null : namedPhone(state[entry.phone]);
    const email = entry.email === undefined ? null : namedEmail(state[entry.email]);
    if (phone === null && email === null) continue;
    if ((phone !== null && phone === ownerPhone) || (email !== null && email === ownerEmail)) continue;
    planned.push({
      role: entry.role,
      ...(phone === null ? {} : { phone }),
      ...(email === null ? {} : { email }),
    });
  }
  return planned;
}

export interface SyncProfileContactsInput {
  itemId: string;
  itemNetwork: string;
  itemDomain: string;
  ownerAccountId: string;
  /** Full plaintext state after the write: public and private fields merged. */
  state: Record<string, unknown>;
  actor: string;
}

const linkKey = (contactId: string, role: string): string => `${contactId}|${role}`;

async function deleteOrphans(tx: Tx, contactIds: Iterable<string>): Promise<number> {
  let deleted = 0;
  // One at a time: each takes a row lock, and the order is the caller's.
  for (const contactId of new Set(contactIds)) {
    if (await deleteContactIfOrphan(tx, contactId)) deleted += 1;
  }
  return deleted;
}

/**
 * Makes the profile's `profile_contact` rows match its named-contact fields,
 * then deletes contacts the removed links left with no account and no link.
 * Same state twice is a no-op. Links are matched on (contact, role).
 */
export async function syncProfileContacts(
  tx: Tx,
  input: SyncProfileContactsInput,
): Promise<{ added: number; removed: number; orphansDeleted: number }> {
  const config = await getNetworkConfigById(input.itemNetwork);
  const entries = getDomainNamedContacts(config, input.itemNetwork, input.itemDomain);

  const existing = await tx
    .select({ id: profile_contact.id, contactId: profile_contact.contactId, role: profile_contact.role })
    .from(profile_contact)
    .where(eq(profile_contact.itemId, input.itemId));
  if (entries.length === 0 && existing.length === 0) return { added: 0, removed: 0, orphansDeleted: 0 };

  const owner = await readContact(input.ownerAccountId, tx);
  const planned = planContactLinks(entries, input.state, {
    ...(owner?.phone ? { phone: owner.phone } : {}),
    ...(owner?.email ? { email: owner.email } : {}),
  });

  const wanted = new Map<string, { contactId: string; role: string }>();
  for (const link of planned) {
    const contactId = await findOrCreateContact(tx, link, input.actor);
    wanted.set(linkKey(contactId, link.role), { contactId, role: link.role });
  }

  const stale = existing.filter((row) => !wanted.has(linkKey(row.contactId, row.role)));
  const have = new Set(existing.map((row) => linkKey(row.contactId, row.role)));
  const missing = [...wanted.entries()].filter(([key]) => !have.has(key)).map(([, link]) => link);

  let added = 0;
  if (missing.length > 0) {
    // The items key is partitioned and needs item_type, which the caller does not pass.
    const [item] = await tx
      .select({ itemType: items.item_type })
      .from(items)
      .where(
        and(
          eq(items.item_network, input.itemNetwork),
          eq(items.item_domain, input.itemDomain),
          eq(items.item_id, input.itemId),
        ),
      )
      .limit(1);
    if (!item) throw new Error('syncProfileContacts: profile not found');
    const inserted = await tx
      .insert(profile_contact)
      .values(
        missing.map((link) => ({
          itemId: input.itemId,
          itemNetwork: input.itemNetwork,
          itemDomain: input.itemDomain,
          itemType: item.itemType,
          contactId: link.contactId,
          role: link.role,
          createdBy: input.actor,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: profile_contact.id });
    added = inserted.length;
  }

  let removed = 0;
  if (stale.length > 0) {
    const gone = await tx
      .delete(profile_contact)
      .where(
        inArray(
          profile_contact.id,
          stale.map((row) => row.id),
        ),
      )
      .returning({ id: profile_contact.id });
    removed = gone.length;
  }

  const orphansDeleted = await deleteOrphans(
    tx,
    stale.map((row) => row.contactId),
  );
  return { added, removed, orphansDeleted };
}

/** Removes every link of a profile (retire) and deletes the contacts left orphaned. */
export async function removeProfileContacts(
  tx: Tx,
  itemId: string,
): Promise<{ removed: number; orphansDeleted: number }> {
  const gone = await tx
    .delete(profile_contact)
    .where(eq(profile_contact.itemId, itemId))
    .returning({ contactId: profile_contact.contactId });
  const orphansDeleted = await deleteOrphans(
    tx,
    gone.map((row) => row.contactId),
  );
  return { removed: gone.length, orphansDeleted };
}

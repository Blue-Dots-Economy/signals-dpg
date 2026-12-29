/**
 * Keeps `profile_contact` in step with the profile fields a domain declares in
 * `named_contacts` (#1047). Runs inside the caller's write transaction.
 */
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { isLookupPhone } from '@dpg/auth';
import { items } from '@dpg/database';
import z, {
  getDomainNamedContacts,
  normalizeE164Phone,
  RESERVED_CONTACT_ROLES,
  type NamedContact,
} from '@dpg/schemas';
import { profile_contact } from '@api/db/postgres/schema';
import { getNetworkConfigById } from '@/network_configs';
import {
  contactValueHashes,
  deleteContactIfOrphan,
  findAccountByEmail,
  findAccountByPhone,
  findOrCreateContact,
  readContactKeys,
} from '@/services/accounts/account_store';
import type { Tx } from '@/services/db_types';

export interface PlannedContactLink {
  role: string;
  phone?: string;
  email?: string;
  /** The person's own name, when the domain says which field holds it. */
  name?: string;
}

/** A link a sync created: the row id, its contact, and the normalised value it was named by. */
export type AddedContactLink = PlannedContactLink & { linkId: string; contactId: string };

const emailSchema = z.email();
/** As the sign-up form allows. */
const MAX_NAME_LENGTH = 200;

const isBlank = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

// normalizeE164Phone accepts shorter numbers than the lookup hash does.
function namedPhone(value: unknown): string | null {
  const phone = typeof value === 'string' ? normalizeE164Phone(value) : null;
  return phone !== null && isLookupPhone(phone) ? phone : null;
}

function namedEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return emailSchema.safeParse(email).success ? email : null;
}

function namedName(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, MAX_NAME_LENGTH).trim() : '';
}

/**
 * The links the profile's fields ask for, with values normalised. A value that
 * is set but does not normalise is dropped and counted in `skipped`; a blank
 * one is not counted.
 */
export function planContactLinks(
  entries: NamedContact[],
  state: Record<string, unknown>,
): { links: PlannedContactLink[]; skipped: number } {
  const links: PlannedContactLink[] = [];
  let skipped = 0;
  const read = (field: string | undefined, normalise: (v: unknown) => string | null): string | null => {
    if (field === undefined || isBlank(state[field])) return null;
    const value = normalise(state[field]);
    if (value === null) skipped += 1;
    return value;
  };
  for (const entry of entries) {
    const phone = read(entry.phone, namedPhone);
    const email = read(entry.email, namedEmail);
    if (phone === null && email === null) continue;
    const name = entry.name === undefined ? '' : namedName(state[entry.name]);
    links.push({
      role: entry.role,
      ...(phone === null ? {} : { phone }),
      ...(email === null ? {} : { email }),
      ...(name === '' ? {} : { name }),
    });
  }
  return { links, skipped };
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

/** Plain code-point order, the order `lockHolders` gets from Postgres for uuid ids; never locale-dependent. */
function byCodePoint(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Locks in id order, so two writers removing the same contacts cannot
 * deadlock. Two profiles swapping contacts in concurrent transactions still
 * can (each holds a KEY SHARE the other's FOR UPDATE waits on); Postgres
 * aborts one, which surfaces as a 500 the caller may retry.
 */
async function deleteOrphans(tx: Tx, contactIds: Iterable<string>): Promise<number> {
  let deleted = 0;
  for (const contactId of [...new Set(contactIds)].sort(byCodePoint)) {
    if (await deleteContactIfOrphan(tx, contactId)) deleted += 1;
  }
  return deleted;
}

export interface SyncProfileContactsResult {
  added: number;
  removed: number;
  orphansDeleted: number;
  skipped: number;
  /** The links this sync created, with the normalised value each was named by. */
  addedLinks: AddedContactLink[];
  /** Roles left unlinked because the named phone and email belong to two accounts. */
  mismatchedRoles: string[];
}

/**
 * The named value to find the contact by (#1243): the one an account already
 * signs in with, so the link lands on that account, else both. Null when the
 * phone and the email belong to two different accounts.
 */
async function valueToLinkBy(tx: Tx, link: PlannedContactLink): Promise<{ phone?: string; email?: string } | null> {
  if (link.phone === undefined || link.email === undefined) return link;
  const byPhone = await findAccountByPhone(link.phone, tx);
  const byEmail = await findAccountByEmail(link.email, tx);
  if (byPhone && byEmail) return byPhone.id === byEmail.id ? link : null;
  return byEmail ? { email: link.email } : link;
}

/**
 * Makes the profile's `profile_contact` rows match its named-contact fields,
 * then deletes contacts the removed links left with no account and no link.
 * Same state twice is a no-op. Links are matched on (contact, role).
 * `skipped` counts named values that did not normalise, for the caller to log.
 * An entry whose phone and email belong to two accounts links neither, and a
 * link it had before is removed.
 */
export async function syncProfileContacts(
  tx: Tx,
  input: SyncProfileContactsInput,
): Promise<SyncProfileContactsResult> {
  const config = await getNetworkConfigById(input.itemNetwork);
  const entries = getDomainNamedContacts(config, input.itemNetwork, input.itemDomain);

  // Reserved roles (the `subject` link) are set by the server, not by fields.
  const existing = (
    await tx
      .select({ id: profile_contact.id, contactId: profile_contact.contactId, role: profile_contact.role })
      .from(profile_contact)
      .where(eq(profile_contact.itemId, input.itemId))
  ).filter((row) => !RESERVED_CONTACT_ROLES.includes(row.role));
  if (entries.length === 0 && existing.length === 0) {
    return { added: 0, removed: 0, orphansDeleted: 0, skipped: 0, addedLinks: [], mismatchedRoles: [] };
  }

  // Compared by hash: the owner's contact is never decrypted here.
  const owner = await readContactKeys(input.ownerAccountId, tx);
  const isOwner = (link: PlannedContactLink): boolean => {
    if (!owner) return false;
    const { phoneHash, emailHash } = contactValueHashes(link);
    return (
      (phoneHash !== null && phoneHash === owner.phoneHash) || (emailHash !== null && emailHash === owner.emailHash)
    );
  };
  const { links, skipped } = planContactLinks(entries, input.state);

  const wanted = new Map<string, { contactId: string; role: string; link: PlannedContactLink }>();
  // An entry naming the owner's own phone or email is dropped whole: the owner
  // is not a named contact, and its other value would give the owner a second
  // contact row.
  const mismatchedRoles: string[] = [];
  for (const link of links) {
    const value = await valueToLinkBy(tx, link);
    if (value === null) {
      mismatchedRoles.push(link.role);
      continue;
    }
    if (isOwner(link)) continue;
    const contactId = await findOrCreateContact(tx, value, input.actor);
    wanted.set(linkKey(contactId, link.role), { contactId, role: link.role, link });
  }

  const stale = existing.filter((row) => !wanted.has(linkKey(row.contactId, row.role)));
  const have = new Set(existing.map((row) => linkKey(row.contactId, row.role)));
  const missing = [...wanted.entries()].filter(([key]) => !have.has(key)).map(([, link]) => link);

  const addedLinks: AddedContactLink[] = [];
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
      .returning({ id: profile_contact.id, contactId: profile_contact.contactId, role: profile_contact.role });
    for (const row of inserted) {
      const planned = wanted.get(linkKey(row.contactId, row.role));
      if (planned) addedLinks.push({ ...planned.link, contactId: row.contactId, linkId: row.id });
    }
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
  return { added: addedLinks.length, removed, orphansDeleted, skipped, addedLinks, mismatchedRoles };
}

export interface AddSubjectContactInput {
  itemId: string;
  itemNetwork: string;
  itemDomain: string;
  itemType: string;
  value: { phone?: string; email?: string };
  /** The child sign-in the profile belongs to, when a child created or claimed it. */
  subjectIdentityId?: string;
  actor: string;
}

/**
 * Links the minor a guardian's profile is about (#1095) under the reserved
 * `subject` role. Unlike a named contact this may be the owner's own contact
 * (a child without a phone of their own shares the guardian's).
 */
export async function addSubjectContact(tx: Tx, input: AddSubjectContactInput): Promise<void> {
  const contactId = await findOrCreateContact(tx, input.value, input.actor);
  await insertSubjectLink(tx, { ...input, contactId, subjectIdentityId: input.subjectIdentityId ?? null });
}

/**
 * The `subject` link of a profile a child session creates: the child's own
 * identity row and the contact it signs in with, both from the server.
 */
export async function linkSubjectIdentity(
  tx: Tx,
  input: Omit<AddSubjectContactInput, 'value' | 'subjectIdentityId'> & { contactId: string; subjectIdentityId: string },
): Promise<void> {
  await insertSubjectLink(tx, input);
}

async function insertSubjectLink(
  tx: Tx,
  input: Omit<AddSubjectContactInput, 'value' | 'subjectIdentityId'> & {
    contactId: string;
    subjectIdentityId: string | null;
  },
): Promise<void> {
  await tx
    .insert(profile_contact)
    .values({
      itemId: input.itemId,
      itemNetwork: input.itemNetwork,
      itemDomain: input.itemDomain,
      itemType: input.itemType,
      contactId: input.contactId,
      role: 'subject',
      subjectIdentityId: input.subjectIdentityId,
      createdBy: input.actor,
    })
    .onConflictDoNothing();
}

/**
 * Gives an own-phone child the guardian's minor profiles about them: every
 * unclaimed `subject` link on the child's contact, on a profile the guardian
 * owns, gets the child's row. Setting `subject_identity_id` once is the one
 * edit this link row takes besides a contact merge. Returns how many profiles
 * were claimed.
 */
export async function claimSubjectProfiles(
  tx: Tx,
  input: { guardianId: string; contactId: string; identityId: string },
): Promise<number> {
  const guardianMinorProfiles = tx
    .select({ itemId: items.item_id })
    .from(items)
    .where(and(eq(items.created_by, input.guardianId), isNotNull(items.subject_birth_year)));
  const claimed = await tx
    .update(profile_contact)
    .set({ subjectIdentityId: input.identityId })
    .where(
      and(
        eq(profile_contact.role, 'subject'),
        eq(profile_contact.contactId, input.contactId),
        isNull(profile_contact.subjectIdentityId),
        inArray(profile_contact.itemId, guardianMinorProfiles),
      ),
    )
    .returning({ id: profile_contact.id });
  return claimed.length;
}

export type AssignSubjectResult =
  | { ok: true }
  | { ok: false; code: 'PROFILE_ALREADY_ASSIGNED' | 'SUBJECT_CONTACT_MISMATCH' };

/**
 * Assigns one of the guardian's minor profiles to one of their child rows.
 * The `subject` link is set once: a link that already names a child is
 * refused. A link on a contact other than the child's sign-in contact is
 * refused too, so the row never names one person by contact and another by
 * identity. A profile with no `subject` link gets one, on the child's sign-in
 * contact. The caller holds the profile's lock and checks that the profile and
 * the child row are both the guardian's.
 */
export async function assignSubjectProfile(
  tx: Tx,
  input: {
    item: { itemId: string; itemNetwork: string; itemDomain: string; itemType: string };
    identity: { id: string; subjectContactId: string };
    actor: string;
  },
): Promise<AssignSubjectResult> {
  const links = await tx
    .select({
      id: profile_contact.id,
      contactId: profile_contact.contactId,
      subjectIdentityId: profile_contact.subjectIdentityId,
    })
    .from(profile_contact)
    .where(and(eq(profile_contact.itemId, input.item.itemId), eq(profile_contact.role, 'subject')))
    .for('update');
  if (links.some((link) => link.subjectIdentityId !== null)) return { ok: false, code: 'PROFILE_ALREADY_ASSIGNED' };
  if (links.some((link) => link.contactId !== input.identity.subjectContactId)) {
    return { ok: false, code: 'SUBJECT_CONTACT_MISMATCH' };
  }
  if (links.length === 0) {
    await tx.insert(profile_contact).values({
      ...input.item,
      contactId: input.identity.subjectContactId,
      role: 'subject',
      subjectIdentityId: input.identity.id,
      createdBy: input.actor,
    });
    return { ok: true };
  }
  await tx
    .update(profile_contact)
    .set({ subjectIdentityId: input.identity.id })
    .where(inArray(profile_contact.id, links.map((link) => link.id)));
  return { ok: true };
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

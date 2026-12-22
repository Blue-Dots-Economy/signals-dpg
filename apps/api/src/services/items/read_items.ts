import type { FastifyBaseLogger } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record, pii_reveal_audit } from '@api/db/postgres/schema';
import type { items } from '@dpg/database';
import { CreatedItemResponse, type ItemReadResponse, type ItemReveal } from '@dpg/schemas';
import { getNetworkConfigById } from '@/network_configs';
import { readContacts, type ContactDetails } from '@/services/accounts/account_store';
import { buildVerificationBlock, loadVerificationRows, settingsFor, type VerificationBlock, type VerificationRow } from '@/services/verification/records';
import { verificationConfig } from '@/config';
import {
  CANONICAL,
  resolveContact,
  resolveNameFallbackField,
  type DomainConfigForName,
  type DomainContactContext,
} from '@/utils/contact_fields';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import type { DbOrTx } from '@/services/db_types';
import type { ItemReadRow } from './item_list_query';

/**
 * Item reads with explicit reveal (signals-dpg#1060, I2/I3), and the decrypt
 * and reveal-audit helpers `/admin/participant/decrypt` shares with them.
 * Private fields leave the API only through `reveal`, and every reveal writes a
 * `pii_reveal_audit` row before the response is sent.
 */

/** The row fields the decrypt helpers read. */
export interface DecryptableItem {
  item_id: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  item_state: unknown;
  item_private_state: string;
}

/**
 * Decrypts one row's private blob, isolating failures: a corrupt or wrong-key
 * `item_private_state` is logged under `<logPrefix>.row_failed` and returns
 * null, so one bad row never fails a batch.
 */
export function decryptRowSafe(
  r: DecryptableItem,
  log: FastifyBaseLogger,
  logPrefix: string,
): Record<string, unknown> | null {
  try {
    const { mergedState } = decryptItemPrivate({
      item_state: asRecord(r.item_state),
      item_private_state: r.item_private_state,
    });
    return mergedState;
  } catch (err) {
    log.error(
      { operation: `${logPrefix}.row_failed`, item_id: r.item_id, err },
      'failed to decrypt item_private_state',
    );
    return null;
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('item_state is not an object');
  return Object.fromEntries(Object.entries(v));
}

/**
 * The per-row domain contact-field context (name fallback = item-type
 * display_name_field, then domain card.title_field). A config lookup failure
 * degrades the row to an empty context (account contact for every field)
 * instead of failing the batch; `getNetworkConfigById` is process-memoised.
 */
export async function resolveDomainContext(
  r: Pick<DecryptableItem, 'item_network' | 'item_domain' | 'item_type'>,
  log: FastifyBaseLogger,
  logPrefix: string,
): Promise<DomainContactContext> {
  const base: DomainContactContext = {
    network: r.item_network,
    domain: r.item_domain,
    itemType: r.item_type,
  };
  let cfg;
  try {
    cfg = await getNetworkConfigById(r.item_network);
  } catch (err) {
    log.error(
      {
        operation: `${logPrefix}.config_lookup_failed`,
        network: r.item_network,
        domain: r.item_domain,
        err,
      },
      'failed to resolve network config for contact resolution; falling back to empty context (account contact)',
    );
    return base;
  }
  const domainCfg = cfg.domains.find((d) => d.id === r.item_domain);
  const nameFallbackField = resolveNameFallbackField(
    domainCfg as DomainConfigForName | undefined,
    r.item_type,
  );
  return {
    ...base,
    contactFields: domainCfg?.contact_fields,
    ...(nameFallbackField ? { nameFallbackField } : {}),
  };
}

/** One revealed item, for its `pii_reveal_audit` row. */
export interface RevealedItem {
  itemId: string;
  ownerId: string;
}

/**
 * One `pii_reveal_audit` row per revealed item, all in one transaction (no
 * action, so the action columns stay null). No-op when nothing was revealed.
 *
 * @throws when the write fails; the caller must not send the revealed data.
 */
export async function writeItemRevealAudit(reveals: readonly RevealedItem[], viewerUserId: string): Promise<void> {
  if (reveals.length === 0) return;
  await db.transaction(async (tx) => {
    await tx.insert(pii_reveal_audit).values(
      reveals.map((r) => ({ viewerUserId, revealedItemId: r.itemId, revealedItemOwner: r.ownerId })),
    );
  });
}

/** The item as the item routes answer it: private columns dropped, timestamps ISO. */
export function serialiseItem(row: typeof items.$inferSelect) {
  return CreatedItemResponse.parse({
    ...row,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  });
}

/** The verification status with no field detail: read from the stored records, no decrypt. */
function verificationStatus(
  settings: Awaited<ReturnType<typeof settingsFor>>,
  active: VerificationRow | undefined,
): Pick<VerificationBlock, 'status' | 'verified_by' | 'verified_at'> {
  if (!settings || !verificationConfig.hash_key) return { status: 'not_applicable', verified_by: null, verified_at: null };
  return active
    ? { status: 'verified', verified_by: active.verifiedBy, verified_at: active.signatureCheckedAt.toISOString() }
    : { status: 'pending', verified_by: null, verified_at: null };
}

/** Item ids among `itemIds` with a recorded profile-creation consent. */
async function itemsWithProfileConsent(exec: DbOrTx, itemIds: string[]): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const rows = await exec
    .selectDistinct({ itemId: consent_record.itemId })
    .from(consent_record)
    .where(
      and(
        eq(consent_record.level, 'item'),
        eq(consent_record.consentCategory, 'profile_creation'),
        inArray(consent_record.itemId, itemIds),
      ),
    );
  return new Set(rows.flatMap((r) => (r.itemId === null ? [] : [r.itemId])));
}

export interface ReadOptions {
  fields: string[] | undefined;
  reveal: readonly ItemReveal[];
  include: ReadonlyArray<'verification' | 'consent' | 'total'>;
}

type VerificationRows = Map<string, { active?: VerificationRow; lastInvalid?: VerificationRow }>;

const LOG_PREFIX = 'items.read';


/** Keeps the named top-level item fields; `item_id` always stays. */
function project(item: CreatedItemResponse, fields: string[] | undefined) {
  if (fields === undefined) return item;
  const keep = new Set([...fields, 'item_id']);
  return CreatedItemResponse.partial().parse(Object.fromEntries(Object.entries(item).filter(([k]) => keep.has(k))));
}

/**
 * Builds the response rows. The private state is decrypted only when a
 * reveal or `include=verification` needs it; a row that fails to decrypt is
 * returned masked with `reveal_failed: true`. Returns the rows and the items
 * whose private data is in the response, for the reveal audit.
 */
export async function buildItemReads(
  rows: ItemReadRow[],
  opts: ReadOptions,
  log: FastifyBaseLogger,
): Promise<{ data: ItemReadResponse[]; revealed: RevealedItem[] }> {
  const revealState = opts.reveal.includes('private_state');
  const revealContact = opts.reveal.includes('contact');
  const withVerification = opts.include.includes('verification');
  const withConsent = opts.include.includes('consent');
  const keys = rows.map((r) => ({ network: r.item_network, domain: r.item_domain, itemType: r.item_type, itemId: r.item_id }));
  const [verificationRows, contacts, consented] = await Promise.all([
    withVerification ? loadVerificationRows(keys) : Promise.resolve<VerificationRows>(new Map()),
    revealContact ? readContacts(rows.map((r) => r.created_by)) : Promise.resolve(new Map<string, ContactDetails>()),
    withConsent ? itemsWithProfileConsent(db, rows.map((r) => r.item_id)) : Promise.resolve(new Set<string>()),
  ]);

  const data: ItemReadResponse[] = [];
  const revealed: RevealedItem[] = [];
  for (const r of rows) {
    const needsPrivate = revealState || revealContact;
    const merged = needsPrivate ? decryptRowSafe(r, log, LOG_PREFIX) : null;
    const failed = needsPrivate && merged === null;
    const item = serialiseItem(r);
    if (revealState && merged) item.item_state = merged;
    const out: ItemReadResponse = { ...project(item, opts.fields), item_id: r.item_id };
    if (revealContact && merged) {
      const account = contacts.get(r.created_by);
      // Rows are built one at a time: the network config is memoised, so this is not a round trip per row.
      const ctx = await resolveDomainContext(r, log, LOG_PREFIX); // NOSONAR typescript:S9382
      out.contact = resolveContact(
        merged,
        { name: account?.name ?? null, email: account?.email ?? null, phone: account?.phone ?? null },
        [...CANONICAL],
        ctx,
        log,
      );
    }
    if (withVerification) {
      const key = { network: r.item_network, domain: r.item_domain, itemType: r.item_type, itemId: r.item_id };
      const settings = await settingsFor(key); // NOSONAR typescript:S9382 at most 100 rows; settings are memoised
      const stored = verificationRows.get(r.item_id);
      // The full block (required/missing fields, attribute hashes) is derived
      // from private values, so it comes only with `reveal=private_state`.
      // Otherwise, and when the reveal's decrypt failed, only the status.
      out.verification =
        revealState && merged
          ? await buildVerificationBlock({ key, state: merged, settings, rows: stored })
          : verificationStatus(settings, stored?.active);
    }
    if (withConsent) out.consent = { profile_creation: consented.has(r.item_id) };
    if (failed && (revealState || revealContact)) out.reveal_failed = true;
    if ((revealState || revealContact) && merged) revealed.push({ itemId: r.item_id, ownerId: r.created_by });
    data.push(out);
  }
  return { data, revealed };
}

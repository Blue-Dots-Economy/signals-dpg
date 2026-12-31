/**
 * The consent ledger: the only writer of `consent_record`, and the reader of
 * the latest row per key. Rows are inserted, never updated or deleted (the
 * database refuses both); a withdrawal is a new row.
 *
 * @module apps/api/services/consent/ledger
 */
import { and, desc, eq, isNull, type SQL } from 'drizzle-orm';
import { consent_record } from '@api/db/postgres/schema';
import { getConfiguredNetworkSchemas } from '@/network_schema_cache';
import {
  resolveConsentVersion,
  type ActionStage,
  type ConsentDocumentCategory,
} from '@/services/consent_version';
import type { DbOrTx } from '@/services/db_types';

export type ConsentInsert = typeof consent_record.$inferInsert;
export type ConsentRow = typeof consent_record.$inferSelect;
export type LedgerCategory = ConsentDocumentCategory | 'action';
export type ConsentDecision = 'given' | 'withdrawn';
export type ConsentGivenBy = 'self' | 'guardian';
export type ConsentVariant = 'adult' | 'u18';
export type ConsentChannel = 'self' | 'link' | 'bulk' | 'voice';

/** Who recorded the rows, and for whom. Server-set from the verified caller, never from a body. */
export interface LedgerContext {
  /** `account:<uuid>` or `service:<client_id>`, as `created_by` is written elsewhere. */
  actor?: string | null;
  onBehalfOrgId?: string | null;
  channel?: ConsentChannel | null;
  /** The voice bot the actor used, kept in the row's `metadata`. */
  voiceClientId?: string;
  idempotencyKey?: string | null;
}

const ACCOUNT_PREFIX = 'account:';
const SERVICE_PREFIX = 'service:';

/** Splits an actor string into the two actor columns; anything else leaves both null. */
export function actorColumns(actor: string | null | undefined): {
  actorAccountId: string | null;
  actorClientId: string | null;
} {
  if (actor?.startsWith(ACCOUNT_PREFIX)) {
    return { actorAccountId: actor.slice(ACCOUNT_PREFIX.length), actorClientId: null };
  }
  if (actor?.startsWith(SERVICE_PREFIX)) {
    return { actorAccountId: null, actorClientId: actor.slice(SERVICE_PREFIX.length) };
  }
  return { actorAccountId: null, actorClientId: null };
}

function metadataVariant(metadata: ConsentInsert['metadata']): ConsentVariant | null {
  const v = metadata?.variant;
  return v === 'adult' || v === 'u18' ? v : null;
}

/**
 * Fills the columns every row carries the same way: `given_by` from a
 * guardian `source`, `variant` from the legacy metadata, and the actor columns
 * from the context. Values already on the row win.
 */
export function normaliseConsentRow(row: ConsentInsert, ctx: LedgerContext = {}): ConsentInsert {
  const actor = actorColumns(ctx.actor);
  return {
    ...row,
    decision: row.decision ?? 'given',
    givenBy: row.givenBy ?? (row.source === 'guardian' ? 'guardian' : 'self'),
    variant: row.variant ?? metadataVariant(row.metadata),
    actorAccountId: row.actorAccountId ?? actor.actorAccountId,
    actorClientId: row.actorClientId ?? actor.actorClientId,
    onBehalfOrgId: row.onBehalfOrgId ?? ctx.onBehalfOrgId ?? null,
    channel: row.channel ?? ctx.channel ?? null,
    ...(ctx.voiceClientId === undefined ? {} : { metadata: { ...row.metadata, voice_client_id: ctx.voiceClientId } }),
    idempotencyKey: row.idempotencyKey ?? ctx.idempotencyKey ?? null,
  };
}

/** Inserts ledger rows and returns them as stored. Call inside the write's transaction. */
export async function recordConsent(
  exec: DbOrTx,
  rows: readonly ConsentInsert[],
  ctx: LedgerContext = {},
): Promise<ConsentRow[]> {
  if (rows.length === 0) return [];
  return exec
    .insert(consent_record)
    .values(rows.map((row) => normaliseConsentRow(row, ctx)))
    .returning();
}

/**
 * One ledger key. A field left out matches any value; `itemId: null` means
 * an account-level row (no item).
 */
export interface ConsentKey {
  accountId?: string;
  itemId?: string | null;
  actionId?: string;
  network?: string;
  category: LedgerCategory;
  actionType?: string;
  stage?: ActionStage;
  givenBy?: ConsentGivenBy;
}

function keyConditions(key: ConsentKey): SQL[] {
  const conds: SQL[] = [eq(consent_record.consentCategory, key.category)];
  if (key.accountId !== undefined) conds.push(eq(consent_record.userId, key.accountId));
  if (key.itemId === null) conds.push(isNull(consent_record.itemId));
  else if (key.itemId !== undefined) conds.push(eq(consent_record.itemId, key.itemId));
  if (key.actionId !== undefined) conds.push(eq(consent_record.actionId, key.actionId));
  if (key.network !== undefined) conds.push(eq(consent_record.network, key.network));
  if (key.actionType !== undefined) conds.push(eq(consent_record.actionType, key.actionType));
  if (key.stage !== undefined) conds.push(eq(consent_record.actionStage, key.stage));
  if (key.givenBy !== undefined) conds.push(eq(consent_record.givenBy, key.givenBy));
  return conds;
}

/** The newest row for a key (highest `seq`), or null when none was ever recorded. */
export async function latestConsent(exec: DbOrTx, key: ConsentKey): Promise<ConsentRow | null> {
  const [row] = await exec
    .select()
    .from(consent_record)
    .where(and(...keyConditions(key)))
    .orderBy(desc(consent_record.seq))
    .limit(1);
  return row ?? null;
}

/** True when the newest row for the key is a `given` one, at any version. */
export async function isConsentHeld(exec: DbOrTx, key: ConsentKey): Promise<boolean> {
  return (await latestConsent(exec, key))?.decision === 'given';
}

export interface VersionCheckInput {
  network: string;
  brand?: string | null;
  category: LedgerCategory;
  actionType?: string;
  stage?: ActionStage;
  variant: ConsentVariant;
  /** The version the person was shown; omit to have the current one stamped. */
  version?: number;
}

export type VersionCheck =
  | { ok: true; version: number }
  | { ok: false; code: 'unknown_network' | 'unknown_brand' | 'consent_not_configured' }
  | { ok: false; code: 'consent_version_stale'; currentVersion: number };

/**
 * Resolves the current document version for a tuple and compares it with the
 * one the caller showed. The network and brand must have a consent config.
 */
export async function checkConsentVersion(input: VersionCheckInput): Promise<VersionCheck> {
  const configs = (await getConfiguredNetworkSchemas()).filter(
    (e) => e.kind === 'consent_config' && e.network === input.network,
  );
  if (configs.length === 0) return { ok: false, code: 'unknown_network' };
  if (input.brand && !configs.some((e) => e.brand === input.brand)) {
    return { ok: false, code: 'unknown_brand' };
  }
  const current = await resolveConsentVersion({
    network: input.network,
    brand: input.brand,
    category: input.category,
    actionType: input.actionType,
    stage: input.stage,
    variant: input.variant,
  });
  if (current === null) return { ok: false, code: 'consent_not_configured' };
  if (input.version !== undefined && input.version !== current) {
    return { ok: false, code: 'consent_version_stale', currentVersion: current };
  }
  return { ok: true, version: current };
}

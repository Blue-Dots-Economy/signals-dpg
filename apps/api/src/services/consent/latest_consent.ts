/**
 * The latest consent row per key and `is_current`, shared by the
 * consent-records reads and the `include=consent` blocks on accounts and items.
 *
 * @module apps/api/services/consent/latest_consent
 */
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { ConsentRecord } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { resolveConsentVersion, type ActionStage } from '@/services/consent_version';
import type { ConsentRow } from './ledger';
import { serialiseConsentRecord } from './serialise_consent_record';

/** The key the latest row is taken over: one row of effective state per key. */
const keyColumns = (): SQL => sql`${consent_record.network}, ${consent_record.consentCategory}, ${consent_record.itemId}, ${consent_record.actionId}, ${consent_record.actionType}, ${consent_record.actionStage}, ${consent_record.givenBy}`;

/** Ids of the latest row per key among the account's rows. */
export const latestIdsOf = (accountId: string): SQL =>
  sql`SELECT DISTINCT ON (${keyColumns()}) ${consent_record.id} FROM ${consent_record} WHERE ${consent_record.userId} = ${accountId} ORDER BY ${keyColumns()}, ${consent_record.seq} DESC`;

const LEDGER_CATEGORIES = ['terms', 'privacy', 'profile_creation', 'action', 'guardian_declaration', 'adult_declaration'] as const;

/** Whether a row is today's effective, current consent. Versions are memoised per request. */
export function currentChecker(): (row: ConsentRow, latest: boolean) => Promise<boolean> {
  const memo = new Map<string, Promise<number | null>>();
  return async (row, latest) => {
    if (!latest || row.decision !== 'given') return false;
    const stage: ActionStage | undefined =
      row.actionStage === 'initiate' || row.actionStage === 'accept' ? row.actionStage : undefined;
    const variant = row.variant === 'u18' ? 'u18' : 'adult';
    const key = [row.network, row.brand, row.consentCategory, row.actionType, stage, variant].join('|');
    let version = memo.get(key);
    if (version === undefined) {
      const category = LEDGER_CATEGORIES.find((c) => c === row.consentCategory);
      version = category
        ? resolveConsentVersion({
            network: row.network,
            brand: row.brand,
            category,
            actionType: row.actionType ?? undefined,
            stage,
            variant,
          })
        : Promise.resolve(null);
      memo.set(key, version);
    }
    return (await version) === row.documentVersion;
  };
}

/** Rows serialised with `is_current`; `latestIds` null means every row is known to be the latest. */
export async function serialiseRows(rows: ConsentRow[], latestIds: Set<string> | null): Promise<ConsentRecord[]> {
  const isCurrent = currentChecker();
  return Promise.all(rows.map(async (r) => serialiseConsentRecord(r, await isCurrent(r, latestIds === null || latestIds.has(r.id)))));
}

/** The latest row per key for the account's account-level consent, for `GET /accounts/{id}?include=consent`. */
export async function latestAccountConsent(accountId: string): Promise<ConsentRecord[]> {
  const rows = await db
    .select()
    .from(consent_record)
    .where(and(eq(consent_record.userId, accountId), isNull(consent_record.itemId), sql`${consent_record.id} IN (${latestIdsOf(accountId)})`))
    .orderBy(desc(consent_record.seq));
  return serialiseRows(rows, null);
}

/** The latest profile-creation row per item, for `include=consent` on item reads. */
export async function latestProfileConsent(itemIds: string[]): Promise<Map<string, ConsentRow>> {
  if (itemIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([consent_record.itemId])
    .from(consent_record)
    .where(and(eq(consent_record.consentCategory, 'profile_creation'), inArray(consent_record.itemId, itemIds)))
    .orderBy(consent_record.itemId, desc(consent_record.seq));
  return new Map(rows.flatMap((r) => (r.itemId === null ? [] : [[r.itemId, r] as const])));
}

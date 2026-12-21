import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Tx } from '@/services/db_types';

/**
 * Namespace of the custody locks in Postgres's two-int4 advisory key space,
 * which is separate from the single-bigint keys `staleness.ts` takes, so the
 * two never contend.
 */
const CUSTODY_LOCK_NAMESPACE = 1023;

const keyFor = (orgId: string, domain: string): number =>
  createHash('sha256').update(`${orgId}:${domain}`).digest().readInt32BE(0);

/**
 * Serialises writers of one (custodian org, domain)'s `item_metrics` rows: a
 * recompute of that org, and a custodian move into or out of it. Held until
 * the transaction ends. Several orgs are locked in sorted key order, so two
 * moves between the same orgs in opposite directions cannot deadlock.
 */
export async function lockCustody(tx: Tx, orgIds: readonly string[], domain: string): Promise<void> {
  const keys = [...new Set(orgIds.map((id) => keyFor(id, domain)))].sort((a, b) => a - b);
  for (const key of keys) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${CUSTODY_LOCK_NAMESPACE}::int, ${key}::int)`);
  }
}

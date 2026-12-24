import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

type Db = (typeof import('@api/db/postgres/drizzle_config'))['db'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * consent_record is insert only: a trigger refuses UPDATE, DELETE and TRUNCATE.
 * Integration suites still remove the rows they wrote, and one rewrites a
 * version to stand for a superseded document. This runs `fn` in a transaction
 * with triggers off for that transaction only (`session_replication_role`,
 * superuser only, which the CI and local test databases are), so the code
 * under test still meets the trigger on every other connection.
 */
export async function withConsentLedgerUnlocked(fn: (tx: Tx) => Promise<unknown>): Promise<void> {
  const { db } = await import('@api/db/postgres/drizzle_config');
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await fn(tx);
  });
}

export async function deleteConsentRecords(where: SQL | undefined): Promise<void> {
  const { consent_record } = await import('@api/db/postgres/schema');
  await withConsentLedgerUnlocked((tx) => tx.delete(consent_record).where(where));
}

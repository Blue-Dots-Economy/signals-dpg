import { sql } from 'drizzle-orm';
import type { DbOrTx } from '@/services/db_types';
import { findAccountById } from '@/services/accounts/account_store';

/**
 * Add `domain` to the account's declared domains (`users.domains`), keeping
 * each domain once. The profile form uses the list to narrow its domain picker
 * and the sign-in domain gate; it authorizes nothing, since each profile
 * carries its own custodian. Item create calls it so the list keeps up with the
 * domains the person actually holds profiles in.
 */
export async function recordUserDomain(
  exec: DbOrTx,
  userId: string,
  domain: string,
  actor: string,
): Promise<void> {
  // One statement: a concurrent append of the same domain re-evaluates the
  // WHERE after the row lock, so the domain is never stored twice.
  await exec.execute(sql`
    UPDATE users
       SET domains = array_append(coalesce(domains, '{}'::text[]), ${domain}::text),
           version = version + 1,
           updated_at = now(),
           updated_by = ${actor}
     WHERE id = ${userId}
       AND NOT (${domain}::text = ANY(coalesce(domains, '{}'::text[])))`);
}

/**
 * `recordUserDomain`, then read the list back.
 *
 * @returns the account's domains after the write, or `null` when the account
 *   does not exist.
 */
export async function appendUserDomain(
  exec: DbOrTx,
  userId: string,
  domain: string,
  actor: string,
): Promise<string[] | null> {
  await recordUserDomain(exec, userId, domain, actor);
  const account = await findAccountById(userId, exec);
  return account ? (account.domains ?? []) : null;
}

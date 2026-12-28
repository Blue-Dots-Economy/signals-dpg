import type { FastifyBaseLogger } from 'fastify';
import { apiConfig } from '@/config';
import type { DbOrTx } from '@/services/db_types';
import { tagUserForDomain } from '@/services/aggregator/default_aggregator';
import { appendUserDomain } from '@/services/items/single_domain_lock';

/** Whether this instance serves `domain`. Only served domains may be declared. */
export function isServedDomain(domain: string): boolean {
  return apiConfig.served_domains.some((binding) => binding.domain === domain);
}

/**
 * Declares `domain` for the account (a repeat is a no-op) and tags the account
 * from that domain's default aggregator. The caller has checked the domain is
 * served. Tagging is best effort: its failure is logged and never fails the
 * declaration.
 *
 * @returns every domain the account has declared, or `null` when the account
 *   does not exist.
 */
export async function declareAccountDomain(
  exec: DbOrTx,
  input: { accountId: string; domain: string; actor: string; log: FastifyBaseLogger },
): Promise<string[] | null> {
  const domains = await appendUserDomain(exec, input.accountId, input.domain, input.actor);
  if (domains === null) return null;
  try {
    await tagUserForDomain(exec, input.accountId, input.domain, input.actor);
  } catch (err) {
    input.log.error({ err, domain: input.domain }, 'default-aggregator tagging failed');
  }
  return domains;
}

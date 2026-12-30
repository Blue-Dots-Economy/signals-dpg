import { and, desc, eq, inArray } from 'drizzle-orm';
import { items } from '@dpg/database';
import type { AccountSummary, HeldItem } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { apiConfig } from '@/config';
import { notMinorProfile } from '@/services/minor_profile';
import { subjectScopeCondition } from '@/services/authz/subject_scope';
import type { CustodyCheck } from '@/services/authz/caller';
import type { ProfileCustody } from '@/services/authz/profile_reach';
import { isContactVerified } from './account_store';

/**
 * Whether the caller may see a profile with this custodian (`ok`),
 * may not (`not_found`), or the org tree cannot answer (`unavailable`).
 */
export type CustodyFilter = (profile: ProfileCustody) => Promise<CustodyCheck>;

/** Which of the account's profiles a caller may see. */
export interface HeldItemScope {
  /** Only profiles the caller reaches; omitted, every profile (the owner). */
  custody?: CustodyFilter;
  /** A minor's profile (#1095) is returned to its owner only, never to an org. */
  includeMinorProfiles: boolean;
  /** A child session: only the profiles whose `subject` row names this identity row. */
  subjectIdentityId?: string;
  network?: string;
  domain?: string;
}

/**
 * The account's profiles in served networks the caller may see, ids and status
 * only, newest first. `unavailable` when the org tree cannot answer for one of
 * them: the caller fails closed.
 */
export async function readHeldItems(accountId: string, scope: HeldItemScope): Promise<HeldItem[] | 'unavailable'> {
  const networks = [...new Set(apiConfig.served_domains.map((d) => d.network))];
  const conditions = [eq(items.created_by, accountId)];
  if (networks.length > 0) conditions.push(inArray(items.item_network, networks));
  if (!scope.includeMinorProfiles) {
    const notMinor = notMinorProfile();
    if (notMinor) conditions.push(notMinor);
  }
  if (scope.subjectIdentityId !== undefined) conditions.push(subjectScopeCondition(scope.subjectIdentityId));
  if (scope.network !== undefined) conditions.push(eq(items.item_network, scope.network));
  if (scope.domain !== undefined) conditions.push(eq(items.item_domain, scope.domain));
  const rows = await db
    .select({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      lifecycle_status: items.lifecycle_status,
      verification_status: items.verification_status,
      custodian_org_id: items.custodian_org_id,
      custodian_coordinator_id: items.custodian_coordinator_id,
    })
    .from(items)
    .where(and(...conditions))
    // Newest first, the order every participant item list uses (#727).
    .orderBy(desc(items.created_at), desc(items.item_id));

  const custody = scope.custody;
  const checks = custody === undefined ? [] : await Promise.all(rows.map((r) => custody(r)));
  if (checks.includes('unavailable')) return 'unavailable';
  return rows
    .filter((_r, i) => custody === undefined || checks[i] === 'ok')
    .map(({ custodian_org_id: _o, custodian_coordinator_id: _c, ...item }) => item);
}

/**
 * Whether the latest account-level terms row and privacy row are both `given`,
 * at any version: in `network` when one is named, else in some network. A
 * withdrawal is a newer row, so it clears this until consent is given again.
 */
export async function hasAccountTerms(accountId: string, network?: string): Promise<boolean> {
  const conditions = [
    eq(consent_record.userId, accountId),
    eq(consent_record.level, 'user'),
    inArray(consent_record.consentCategory, ['terms', 'privacy']),
  ];
  if (network !== undefined) conditions.push(eq(consent_record.network, network));
  const rows = await db
    .select({ network: consent_record.network, category: consent_record.consentCategory, decision: consent_record.decision })
    .from(consent_record)
    .where(and(...conditions))
    .orderBy(desc(consent_record.seq));
  const latest = new Map<string, string>();
  for (const r of rows) {
    const key = `${r.network}|${r.category}`;
    if (!latest.has(key)) latest.set(key, r.decision);
  }
  return [...new Set(rows.map((r) => r.network))].some(
    (n) => latest.get(`${n}|terms`) === 'given' && latest.get(`${n}|privacy`) === 'given',
  );
}

/** The account as the accounts resource returns it: ids and status only. */
export async function readAccountSummary(
  accountId: string,
  scope: HeldItemScope,
): Promise<AccountSummary | 'unavailable'> {
  const [held_items, terms_accepted, contact_verified] = await Promise.all([
    readHeldItems(accountId, scope),
    hasAccountTerms(accountId, scope.network),
    isContactVerified(accountId),
  ]);
  if (held_items === 'unavailable') return 'unavailable';
  return { account_id: accountId, terms_accepted, contact_verified, held_items };
}

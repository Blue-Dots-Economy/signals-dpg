import { and, desc, eq, inArray } from 'drizzle-orm';
import { items } from '@dpg/database';
import type { AccountSummary, HeldItem } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { apiConfig } from '@/config';
import { notMinorProfile } from '@/services/minor_profile';
import { subjectScopeCondition } from '@/services/authz/subject_scope';
import type { CustodyCheck } from '@/services/authz/caller';
import { isContactVerified } from './account_store';

/**
 * Whether the caller may see a profile held by this custodian org (`ok`),
 * may not (`not_found`), or the org tree cannot answer (`unavailable`).
 */
export type CustodyFilter = (custodianOrgId: string | null) => Promise<CustodyCheck>;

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
    })
    .from(items)
    .where(and(...conditions))
    // Newest first, the order every participant item list uses (#727).
    .orderBy(desc(items.created_at), desc(items.item_id));

  const custody = scope.custody;
  if (custody === undefined) return rows.map(({ custodian_org_id: _c, ...item }) => item);
  const custodians = [...new Set(rows.map((r) => r.custodian_org_id))];
  const checks = await Promise.all(custodians.map((c) => custody(c)));
  if (checks.includes('unavailable')) return 'unavailable';
  const reached = new Set(custodians.filter((_c, i) => checks[i] === 'ok'));
  return rows
    .filter((r) => reached.has(r.custodian_org_id))
    .map(({ custodian_org_id: _c, ...item }) => item);
}

/**
 * Whether account-level terms and privacy are both on the ledger, at any
 * version: in `network` when one is named, else in any network. Current-version
 * consent status is #1061's consent resource.
 */
export async function hasAccountTerms(accountId: string, network?: string): Promise<boolean> {
  const conditions = [
    eq(consent_record.userId, accountId),
    eq(consent_record.level, 'user'),
    inArray(consent_record.consentCategory, ['terms', 'privacy']),
  ];
  if (network !== undefined) conditions.push(eq(consent_record.network, network));
  const rows = await db
    .selectDistinct({ category: consent_record.consentCategory })
    .from(consent_record)
    .where(and(...conditions));
  const categories = new Set(rows.map((r) => r.category));
  return categories.has('terms') && categories.has('privacy');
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

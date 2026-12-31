import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { member } from '@api/db/postgres/schema/auth';
import { authConfig } from '@/config';

/** Whether the account has a `member` row in this very organisation. */
export async function isOrgMember(userId: string, orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.userId, userId), eq(member.organizationId, orgId)))
    .limit(1);
  return row !== undefined;
}

/**
 * Whether a call may act for the `network_service` org it names; true for every
 * other caller. The acting-org preHandler, which must run first, only checks
 * that the account is a member of some org. The proof is a `member` row in the
 * named org, or a token grant that lists it when `ACTING_ORG_SOURCE` enforces
 * grants. A wildcard grant names no org, so it proves nothing here. Throws when
 * the membership cannot be read.
 */
export async function mayActForServiceOrg(
  request: Pick<FastifyRequest, 'acting_org' | 'acting_org_grant'>,
): Promise<boolean> {
  const org = request.acting_org;
  if (org?.org_type !== 'network_service') return true;
  if (authConfig.acting_org_claim_enforced && request.acting_org_grant?.includes(org.org_id)) return true;
  return isOrgMember(org.service_user_id, org.org_id);
}

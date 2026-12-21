import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { member, organization } from '@api/db/postgres/schema';

/**
 * Names the integrating service behind an authenticated request, from the
 * verified credential only, never from header presence:
 * - a Keycloak service token: its client id (`azp`);
 * - a verified `x-api-key`: the slug of the service org its owner is the
 *   `service` member of (Keycloak client id == `organization.slug`).
 * `null` for a person, an unverified header, a key owner that is not the
 * service member of exactly one org, or a forwarded user token (#1054): that
 * runs as its paired service but must not pass service-only allowlists.
 */
export async function resolveServicePrincipal(
  request: Pick<FastifyRequest, 'service_client_id' | 'api_key_user_id' | 'forwarded_user'>,
): Promise<string | null> {
  if (request.forwarded_user) return null;
  if (request.service_client_id) return request.service_client_id;
  const keyOwner = request.api_key_user_id;
  if (!keyOwner) return null;
  const rows = await db
    .select({ slug: organization.slug })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(member.userId, keyOwner), eq(member.role, 'service')))
    .limit(2);
  const [only] = rows;
  return rows.length === 1 && only?.slug ? only.slug : null;
}

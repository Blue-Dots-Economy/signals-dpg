import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import {
  member as memberTable,
  organization as organizationTable,
} from '@api/db/postgres/schema/auth';
import { verifyApiKey } from '@api/plugins/auth/verify_api_key';

/** The Exchange Adapter's service organization (`seed_service_users.ts`). */
export const EXCHANGE_ADAPTER_ORG_SLUG = 'exchange-adapter';
const SERVICE_MEMBER_ROLE = 'service';

/**
 * True when the request's `x-api-key` belongs to the Exchange Adapter's
 * service user. Discover and markers are public routes with no auth
 * middleware, so the key is read here; a missing or invalid key is a public
 * caller, as before. The Adapter gets this exchange's own records only: never
 * copies of other exchanges' records (R1.5 T21).
 */
export async function isExchangeAdapterCaller(request: FastifyRequest): Promise<boolean> {
  const key = request.headers['x-api-key'];
  if (typeof key !== 'string' || key === '') return false;

  const verified = await verifyApiKey(key);
  if (!verified.valid || !verified.userId) return false;

  const [row] = await db
    .select({ id: organizationTable.id })
    .from(memberTable)
    .innerJoin(organizationTable, eq(organizationTable.id, memberTable.organizationId))
    .where(
      and(
        eq(memberTable.userId, verified.userId),
        eq(memberTable.role, SERVICE_MEMBER_ROLE),
        eq(organizationTable.slug, EXCHANGE_ADAPTER_ORG_SLUG),
      ),
    )
    .limit(1);
  return Boolean(row);
}

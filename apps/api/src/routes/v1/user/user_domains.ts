import z from '@dpg/schemas';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { findAccountById } from '@/services/accounts/account_store';
import { declareAccountDomain, isServedDomain } from '@/services/accounts/declare_domain';
import { requestActor } from '@/utils/audit_actor';
import { deprecatedRoute, STANDARD_ROUTES_DEPRECATED_AT, STANDARD_ROUTES_SUNSET_AT } from '@/utils/deprecation';

// `.max(1)`: one domain per call; repeat the call to declare another.
const SetDomainsBody = z.object({ domains: z.array(z.string().min(1)).min(1).max(1) });
const DomainsResponse = z.object({ domains: z.array(z.string()) });
type SetReq = FastifyRequest<{ Body: z.infer<typeof SetDomainsBody> }>;

// Replaced by `domains` on GET and PATCH /api/v1/users/{user_id}; kept until
// Signals UI builds older than signals-dpg#1175 are gone.
const deprecated = deprecatedRoute({
  deprecatedAt: STANDARD_ROUTES_DEPRECATED_AT,
  sunsetAt: STANDARD_ROUTES_SUNSET_AT,
  successor: '/api/v1/users/{user_id}',
});

/**
 * The domain roles the current user has declared, persisted at signup and on
 * every item create. The profile form uses them to narrow its domain picker
 * and the sign-in domain gate reads them. Not an authorization
 * boundary: a person may hold profiles in several domains, and each profile's
 * custodian (`items.custodian_org_id`) decides who may read and change it.
 *
 * POST appends the domain (a repeat is a no-op) and answers with every declared
 * domain. Null column → empty array.
 */
export const user_domains: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/domains',
    config: { rbac: { access: 'signed_in' } },
    method: 'GET',
    preHandler: auth_middleware_if_enabled,
    onRequest: deprecated,
    schema: { tags: ['user'], deprecated: true, response: { 200: DomainsResponse } },
    handler: get_domains_handler,
  });

  fastify.route({
    url: '/domains',
    config: { rbac: { access: 'signed_in' } },
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    onRequest: deprecated,
    schema: { tags: ['user'], deprecated: true, body: SetDomainsBody, response: { 200: DomainsResponse } },
    handler: set_domains_handler,
  });
};

const get_domains_handler = async (request: FastifyRequest, reply: FastifyReply) => {
  const userId = request.user?.id;
  if (!userId) return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authenticated user is required' });
  const account = await findAccountById(userId);
  return reply.code(200).send({ domains: account?.domains ?? [] });
};

const set_domains_handler = async (request: SetReq, reply: FastifyReply) => {
  const userId = request.user?.id;
  if (!userId) return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authenticated user is required' });

  // Only real served domains may be stored — reject arbitrary strings, which
  // would otherwise poison the profile-form picker (empty → creation lockout).
  const invalid = request.body.domains.filter((d) => !isServedDomain(d));
  if (invalid.length > 0) {
    return reply.code(400).send({ error: 'UNSERVED_DOMAIN', message: `Not served: ${invalid.join(', ')}` });
  }

  const [requested] = request.body.domains;
  const domains = await declareAccountDomain(db, {
    accountId: userId,
    domain: requested,
    actor: requestActor(request),
    log: request.log,
  });
  return reply.code(200).send({ domains: domains ?? [requested] });
};

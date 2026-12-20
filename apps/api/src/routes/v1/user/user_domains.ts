import z from '@dpg/schemas';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { apiConfig } from '@/config';
import { findAccountById } from '@/services/accounts/account_store';
import { requestActor } from '@/utils/audit_actor';
import { tagUserForDomain } from '@/services/aggregator/default_aggregator';
import { appendUserDomain } from '@/services/items/single_domain_lock';

// `.max(1)`: one domain per call; repeat the call to declare another.
const SetDomainsBody = z.object({ domains: z.array(z.string().min(1)).min(1).max(1) });
const DomainsResponse = z.object({ domains: z.array(z.string()) });
type SetReq = FastifyRequest<{ Body: z.infer<typeof SetDomainsBody> }>;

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
    schema: { tags: ['user'], response: { 200: DomainsResponse } },
    handler: get_domains_handler,
  });

  fastify.route({
    url: '/domains',
    config: { rbac: { access: 'signed_in' } },
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    schema: { tags: ['user'], body: SetDomainsBody, response: { 200: DomainsResponse } },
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
  const served = new Set(apiConfig.served_domains.map((b) => b.domain));
  const invalid = request.body.domains.filter((d) => !served.has(d));
  if (invalid.length > 0) {
    return reply.code(400).send({ error: 'UNSERVED_DOMAIN', message: `Not served: ${invalid.join(', ')}` });
  }

  const [requested] = request.body.domains;
  const actor = requestActor(request);

  const domains = await appendUserDomain(db, userId, requested, actor);
  if (domains === null) return reply.code(200).send({ domains: [requested] });

  // The account's onboarding org: the default aggregator of the first domain
  // joined. No-op when it already has one or no default is nominated.
  // Best-effort: a tagging failure must not fail the domain write.
  try {
    await tagUserForDomain(db, userId, requested, actor);
  } catch (err) {
    request.log.error({ err, userId, domain: requested }, 'default-aggregator tagging failed');
  }
  return reply.code(200).send({ domains });
};

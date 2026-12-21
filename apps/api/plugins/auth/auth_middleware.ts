import { FastifyReply, FastifyRequest } from 'fastify';
import { authConfig } from '../../src/config';
import { findAccountById, readContact } from '../../src/services/accounts/account_store';
import { resolveKeycloakSession, sendAuthFailure } from './resolve_session';
import { resolveBrowserSession } from './resolve_browser_session';
import { verifyApiKey } from './verify_api_key';
import { RouteAccessSchema, type Capability } from '../../src/plugins/route_access';
import { checkCapability } from '../../src/services/authz/opa_decision';

/**
 * Populates `request.user` from whichever credential the caller presented,
 * tried in this order:
 *
 *   1. `x-api-key`: integrating DPGs. Verified in process against the `apikey`
 *      table by `verify_api_key.ts`.
 *   2. the `sid` cookie: a human who logged in through the BFF. This is the
 *      only channel a browser has; the tokens behind it live in Redis.
 *   3. `Authorization: Bearer <keycloak jwt>`: an integrating DPG's
 *      client-credentials token, or a coordinator token it forwards (#1054,
 *      capability routes only). Any other human token is refused
 *      (AUTH-VULN-03/04); see `resolve_session.ts`.
 *
 * A request that resolves none of these is unauthenticated.
 *
 * Both service credentials are accepted at once as a compatibility window:
 * aggregator-dpg and voice-dpg cannot cut over in the same deploy. `x-api-key`
 * goes only once both show zero traffic on it, and the `apikey` table only
 * once signals-search stops reading it.
 */
export async function auth_middleware(
  request: FastifyRequest,
  reply: FastifyReply
) {
  // API key first, with no fallback: an invalid `x-api-key` gets 403 rather
  // than a second chance via another channel.
  const apiKey = request.headers['x-api-key'];

  if (typeof apiKey === 'string') {
    const verified = await verifyApiKey(apiKey);

    if (!verified.valid) {
      return reply.status(403).send({
        code: 'INVALID_API_KEY',
        error: 'Forbidden',
        message: 'Invalid API key provided',
      });
    }

    const keyUserId = verified.userId;
    request.api_key_user_id = keyUserId;
    const owner = await findAccountById(keyUserId);
    // A service owner has no contact row, so its email is ''.
    const details = owner ? await readContact(owner.id) : null;

    request.user = owner
      ? {
          id: owner.id,
          email: details?.email ?? '',
          name: details?.name ?? '',
          role: owner.role,
        }
      : ({ id: keyUserId } as typeof request.user);

    return;
  }

  // Browser session cookie. `fallthrough` (no cookie, or a cookie with no
  // session behind it) is not an error: the bearer path is tried next.
  const browser = await resolveBrowserSession(request, reply);
  if (browser.ok) return;
  if ('failure' in browser) return sendAuthFailure(reply, browser.failure);

  // Service bearer, the last channel. Anything it neither resolves nor fails
  // explicitly is unauthenticated.
  const keycloak = await resolveKeycloakSession(request);
  if (keycloak.ok) {
    const forwarded = request.forwarded_user;
    if (!forwarded) return;
    const capability = routeCapability(request);
    if (capability === undefined) {
      return reply.status(403).send({
        code: 'FORWARDED_ROUTE_NOT_ALLOWED',
        error: 'Forbidden',
        message: 'A forwarded user token may only call routes that act for an org',
      });
    }
    return checkForwardedCapability(request, reply, forwarded, capability);
  }
  if ('failure' in keycloak) return sendAuthFailure(reply, keycloak.failure);

  return reply.status(401).send({
    code: 'UNAUTHORIZED',
    error: 'Unauthorized',
    message: 'Missing or invalid authentication',
  });
}

/**
 * The capability the route declares (`config.rbac`), i.e. it acts for an org
 * and runs acting_org. A forwarded coordinator token (#1054) is allowed only
 * there; every other rule, or none, gives `undefined` and is refused.
 */
function routeCapability(request: FastifyRequest): Capability | undefined {
  const parsed = RouteAccessSchema.safeParse(request.routeOptions?.config?.rbac);
  return parsed.success && 'capability' in parsed.data ? parsed.data.capability : undefined;
}

/**
 * Asks OPA whether the forwarded coordinator's roles hold the route's
 * capability (#1052). Fails closed when OPA cannot answer, in every mode.
 * Logs carry the subject and role count only, never contact details.
 */
async function checkForwardedCapability(
  request: FastifyRequest,
  reply: FastifyReply,
  forwarded: NonNullable<FastifyRequest['forwarded_user']>,
  capability: Capability,
) {
  const decision = await checkCapability({ roles: forwarded.roles, capability }, request.log);
  if (decision.kind === 'unavailable') {
    return reply.status(503).send({
      code: 'PERMISSIONS_UNAVAILABLE',
      error: 'Service Unavailable',
      message: 'Permissions cannot be checked right now; try again shortly',
    });
  }
  if (decision.allow) return;
  if (decision.mode === 'log') {
    request.log.warn(
      {
        capability,
        roles_count: forwarded.roles.length,
        reasons: decision.reasons,
        forwarded_sub: forwarded.sub,
      },
      'capability_check_would_refuse',
    );
    return;
  }
  request.log.info(
    { capability, roles_count: forwarded.roles.length, reasons: decision.reasons },
    'capability_check_refused',
  );
  return reply.status(403).send({
    code: 'CAPABILITY_NOT_HELD',
    error: 'Forbidden',
    message: `Your role does not allow ${capability}`,
  });
}

export async function auth_middleware_if_enabled(
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (!authConfig.middleware_enabled) {
    return;
  }

  return auth_middleware(request, reply);
}

import { FastifyReply, FastifyRequest } from 'fastify';
import { authConfig } from '../../src/config';
import { findAccountById, readContact } from '../../src/services/accounts/account_store';
import { resolveKeycloakSession, sendAuthFailure } from './resolve_session';
import { resolveBrowserSession } from './resolve_browser_session';
import { verifyApiKey } from './verify_api_key';
import { routeRule, type Capability } from '../../src/plugins/route_access';
import { checkForwardedCapability } from '../../src/services/authz/opa_decision';
import { callerChannel } from '../../src/services/authz/caller_channel';
import { voiceRouteGate } from '../../src/services/authz/voice_fence';
import { sendProblem } from '../../src/utils/problem';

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
 *      capability routes only). A client in `SERVICE_NARROWED_CLIENT_IDS`
 *      reaches only `narrowed_service` routes. Any other human token is
 *      refused (AUTH-VULN-03/04); see `resolve_session.ts`.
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
  // Only the cookie path below may set these, from the server-side session.
  delete request.subject_scope;
  delete request.identity_choice_pending;
  delete request.session_subject;

  // API key first, with no fallback: an invalid `x-api-key` gets 403 rather
  // than a second chance via another channel.
  const apiKey = request.headers['x-api-key'];

  if (typeof apiKey === 'string') return authenticateApiKey(request, reply, apiKey);

  // Browser session cookie. `fallthrough` (no cookie, or a cookie with no
  // session behind it) is not an error: the bearer path is tried next.
  const browser = await resolveBrowserSession(request, reply);
  if (browser.ok) {
    const routeConfig = request.routeOptions?.config;
    if (request.identity_choice_pending && routeConfig?.identity_choice_allowed !== true) {
      return sendProblem(request, reply, 409, 'IDENTITY_CHOICE_REQUIRED', 'Choose who is using the app first');
    }
    // A session acting for a child reaches only routes that opt in.
    if (request.subject_scope && routeConfig?.subject_scope_allowed !== true) {
      return sendProblem(
        request,
        reply,
        403,
        'SESSION_SCOPE_NOT_ALLOWED',
        'This is not available while signed in for a child',
      );
    }
    // On an owner route a cookie session acts for itself, never for an org.
    if (routeRule(request).owner && request.headers['x-acting-org-id'] !== undefined) {
      return reply.status(400).send({
        code: 'ACTING_ORG_NOT_ALLOWED',
        error: 'Bad Request',
        message: 'x-acting-org-id is not accepted on this route for a signed-in user',
      });
    }
    return;
  }
  if ('failure' in browser) return sendAuthFailure(reply, browser.failure);

  // Service bearer, the last channel. Anything it neither resolves nor fails
  // explicitly is unauthenticated.
  const keycloak = await resolveKeycloakSession(request);
  if (keycloak.ok) return authorizeServiceBearer(request, reply);
  if ('failure' in keycloak) return sendAuthFailure(reply, keycloak.failure);

  return reply.status(401).send({
    code: 'UNAUTHORIZED',
    error: 'Unauthorized',
    message: 'Missing or invalid authentication',
  });
}

/**
 * Verifies an `x-api-key` and populates `request.user` from its owner.
 */
async function authenticateApiKey(
  request: FastifyRequest,
  reply: FastifyReply,
  apiKey: string,
) {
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

  return voiceRouteGate(request, reply);
}

/**
 * Applies the route limits for a resolved service bearer: a narrowed client
 * reaches only its routes, and a forwarded user token needs a capability route.
 */
async function authorizeServiceBearer(request: FastifyRequest, reply: FastifyReply) {
  const forwarded = request.forwarded_user;
  if (!forwarded) {
    // A narrowed service client (SERVICE_NARROWED_CLIENT_IDS) may call only
    // the routes marked for it.
    if (callerChannel(request) === 'narrowed' && !routeRule(request).narrowedService) {
      return reply.status(403).send({
        code: 'SERVICE_ROUTE_NOT_ALLOWED',
        error: 'Forbidden',
        message: 'This service client may not call this route',
      });
    }
    return voiceRouteGate(request, reply);
  }
  const { capability } = routeRule(request);
  if (capability === undefined) {
    return reply.status(403).send({
      code: 'FORWARDED_ROUTE_NOT_ALLOWED',
      error: 'Forbidden',
      message: 'A forwarded user token may only call routes that act for an org',
    });
  }
  return checkForwardedRoute(request, reply, forwarded, capability);
}

/**
 * Asks OPA whether the forwarded coordinator's roles hold the route's
 * capability (#1052). Fails closed when OPA cannot answer, in every mode.
 */
async function checkForwardedRoute(
  request: FastifyRequest,
  reply: FastifyReply,
  forwarded: NonNullable<FastifyRequest['forwarded_user']>,
  capability: Capability,
) {
  const outcome = await checkForwardedCapability(forwarded, capability, request.log);
  if (outcome === 'unavailable') {
    return reply.status(503).send({
      code: 'PERMISSIONS_UNAVAILABLE',
      error: 'Service Unavailable',
      message: 'Permissions cannot be checked right now; try again shortly',
    });
  }
  if (outcome === 'ok') return;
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

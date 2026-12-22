import z from '@dpg/schemas';
import type { FastifyRequest } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { SESSION_COOKIE } from '@api/plugins/auth/resolve_browser_session';
import { readSession, updateSession } from '@/services/auth/browser_session';
import { claimAppFirstLogin } from '@/services/auth/app_first_login';
import { readIdentityLabel } from '@/services/accounts/account_store';

const MeResponse = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  role: z.string().nullable(),
  /**
   * True only in the person's first browser session in the app (not the
   * first time the account was created — voice and aggregators create users
   * without a browser). The UI plays its welcome tours then. Always false for
   * service credentials.
   */
  first_login: z.boolean(),
  /**
   * Set when this browser session acts for a child of the account holder:
   * `id` and `role` are the guardian account's, `name` is the child's,
   * `email` is empty (the guardian's contact details are not the child's to
   * read), and only that child's profiles are in reach. `label` is the
   * child's name.
   */
  session_scope: z
    .object({ kind: z.literal('child'), identity_id: z.string().uuid(), label: z.string() })
    .nullable(),
  /**
   * True when the sign-in has several identities (the account holder and
   * children sharing one phone) and none is chosen yet. The account fields are
   * empty then; the UI shows the chooser (`GET /auth/identities`).
   */
  identity_choice_required: z.boolean(),
});

const ErrorResponse = z.object({
  code: z.string(),
  error: z.string(),
  message: z.string(),
});

/**
 * "Who am I", resolved from the local `user` mirror.
 *
 * After login the UI knows nothing about the signals-side user; this endpoint
 * gives it its session object and, because it runs the auth middleware, also
 * triggers first-login provisioning of the mirror.
 *
 * Returns the mirror's view, not the token's claims: `role` and the id are
 * signals-local, and the UI should render what the API will authorize.
 *
 * This group has no group-level auth hook (see apps/api/CLAUDE.md), so the
 * route declares its own preHandler.
 */
export const auth_me: FastifyPluginAsyncZod = function (fastify) {
  fastify.route({
    url: '/me',
    config: { rbac: { access: 'signed_in' }, identity_choice_allowed: true, subject_scope_allowed: true },
    method: 'GET',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['auth'],
      response: { 200: MeResponse, 401: ErrorResponse, 500: ErrorResponse },
    },
    handler: async (request, reply) => {
      if (request.identity_choice_pending) {
        return reply.code(200).send({
          id: '',
          email: '',
          name: '',
          role: null,
          first_login: false,
          session_scope: null,
          identity_choice_required: true,
        });
      }

      // Reachable when AUTH_MIDDLEWARE_ENABLED=false (the local dev / seed-script
      // kill switch) — the preHandler is skipped, so there is no user to report.
      if (!request.user?.id) {
        return reply.code(401).send({
          code: 'UNAUTHORIZED',
          error: 'Unauthorized',
          message: 'Missing or invalid authentication',
        });
      }

      let sessionScope: z.infer<typeof MeResponse>['session_scope'] = null;
      if (request.subject_scope) {
        const identityId = request.subject_scope.identity_id;
        try {
          const label = await readIdentityLabel(identityId);
          sessionScope = { kind: 'child', identity_id: identityId, label: label ?? '' };
        } catch (err) {
          request.log.error({ err }, 'auth/me: could not read the session identity label');
          return reply.code(500).send({
            code: 'INTERNAL_ERROR',
            error: 'Internal Server Error',
            message: 'Could not read the session',
          });
        }
      }

      return reply.code(200).send({
        id: request.user.id,
        email: sessionScope ? '' : (request.user.email ?? ''),
        name: sessionScope ? sessionScope.label : (request.user.name ?? ''),
        role: request.user.role ?? null,
        first_login: await firstLoginOf(request),
        session_scope: sessionScope,
        identity_choice_required: false,
      });
    },
  });
  // Plugins return a promise; nothing here awaits (the route registers synchronously).
  return Promise.resolve();
};

/**
 * Whether this request's browser session is the person's first in the app.
 * Decided on the session's first ask and cached on the session. Only a
 * browser session counts: an `x-api-key` or client-credentials caller (voice,
 * aggregator) is never a first login. A failure answers false — missing a
 * welcome tour beats replaying it on every visit.
 */
async function firstLoginOf(request: FastifyRequest): Promise<boolean> {
  // The marker belongs to the account holder; a child's session leaves it alone.
  if (request.subject_scope) return false;
  const sessionId = request.cookies?.[SESSION_COOKIE];
  if (!sessionId || typeof request.headers['x-api-key'] === 'string' || request.service_client_id) {
    return false;
  }
  try {
    const session = await readSession(sessionId);
    if (!session) return false;
    if (session.firstLogin !== undefined) return session.firstLogin;
    const first = await claimAppFirstLogin(request.user.id);
    await updateSession(sessionId, { firstLogin: first });
    return first;
  } catch (err) {
    request.log.warn({ err, user_id: request.user.id }, 'first-login check failed — treated as not first');
    return false;
  }
}

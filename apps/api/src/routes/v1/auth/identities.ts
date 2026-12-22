import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { ProblemOrLegacyResponse, ProblemResponse } from '@dpg/schemas';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { SESSION_COOKIE } from '@api/plugins/auth/resolve_browser_session';
import {
  findIdentitiesBySubject,
  findIdentityForSubject,
  readContact,
  readIdentityLabel,
  type IdentityRow,
} from '@/services/accounts/account_store';
import { rotateSession } from '@/services/auth/browser_session';
import { minorSessionsGate, usableIdentityRows } from '@/services/auth/minor_sessions';
import { cookieOptions } from '@/routes/v1/auth/session';
import { sendProblem } from '@/utils/problem';

const GUARDIAN_FALLBACK_LABEL = 'Parent or guardian';

const IdentityEntry = z.object({
  identity_id: z.string().uuid(),
  kind: z.enum(['guardian', 'child']),
  /** A name to show in the chooser; never a phone or email. */
  label: z.string(),
});

const IdentitiesResponse = z.object({ identities: z.array(IdentityEntry) });

const SelectBody = z.object({ identity_id: z.string().uuid() });

const SelectResponse = z.object({
  identity_id: z.string().uuid(),
  /** The session's new CSRF token; the old one no longer works. */
  csrf_token: z.string(),
});

/**
 * "Who is using the app?": the identity rows of this browser session's sign-in
 * (the account holder and each child on a shared phone), and the choice of
 * one. Cookie sessions only; the choice is stored in the server-side session
 * and every other route reads it from there.
 */
export const auth_identities: FastifyPluginAsyncZod = function (fastify) {
  fastify.route({
    url: '/identities',
    method: 'GET',
    config: { rbac: { access: 'signed_in' }, identity_choice_allowed: true, subject_scope_allowed: true },
    preHandler: auth_middleware_if_enabled,
    schema: {
      operationId: 'listSignInIdentities',
      tags: ['auth'],
      summary: 'List who can use this sign-in',
      security: [{ sessionAuth: [] }],
      response: { 200: IdentitiesResponse, 401: ProblemOrLegacyResponse, 403: ProblemOrLegacyResponse, 500: ProblemResponse },
    },
    handler: async (request, reply) => {
      const sub = request.session_subject;
      if (sub === undefined) return sessionOnly(request, reply);
      try {
        const rows = usableIdentityRows(await findIdentitiesBySubject(sub));
        const identities = await Promise.all(rows.map((row) => toEntry(row)));
        return reply.code(200).send({ identities });
      } catch (err) {
        request.log.error({ err }, 'auth/identities: could not list identities');
        return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'Could not list who can use this sign-in');
      }
    },
  });

  fastify.route({
    url: '/identities/select',
    method: 'POST',
    config: { rbac: { access: 'signed_in' }, identity_choice_allowed: true, subject_scope_allowed: true },
    preHandler: auth_middleware_if_enabled,
    schema: {
      operationId: 'selectSignInIdentity',
      tags: ['auth'],
      summary: 'Choose who is using the app',
      security: [{ sessionAuth: [], csrfToken: [] }],
      body: SelectBody,
      response: {
        200: SelectResponse,
        401: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        500: ProblemResponse,
      },
    },
    handler: async (request, reply) => {
      const sub = request.session_subject;
      const sessionId = request.cookies?.[SESSION_COOKIE];
      if (sub === undefined || sessionId === undefined) return sessionOnly(request, reply);
      try {
        const row = await findIdentityForSubject(request.body.identity_id, sub);
        if (!row) {
          return sendProblem(request, reply, 404, 'IDENTITY_NOT_FOUND', 'No such person on this sign-in');
        }
        const gate = minorSessionsGate();
        if (row.role === 'child' && !gate.ok) return sendProblem(request, reply, 403, gate.code, gate.message);
        const rotated = await rotateSession(sessionId, { identityId: row.id });
        if (!rotated) {
          return sendProblem(request, reply, 401, 'SESSION_EXPIRED', 'Please sign in again');
        }
        reply.setCookie(SESSION_COOKIE, rotated.sessionId, cookieOptions());
        return reply.code(200).send({ identity_id: row.id, csrf_token: rotated.csrfToken });
      } catch (err) {
        request.log.error({ err }, 'auth/identities: could not select an identity');
        return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'Could not change who is using the app');
      }
    },
  });

  return Promise.resolve();
};

function sessionOnly(request: FastifyRequest, reply: FastifyReply) {
  return sendProblem(request, reply, 403, 'SESSION_ONLY', 'Only a signed-in browser session can do this');
}

async function toEntry(row: IdentityRow): Promise<z.infer<typeof IdentityEntry>> {
  if (row.role === 'child') {
    return { identity_id: row.id, kind: 'child', label: (await readIdentityLabel(row.id)) ?? '' };
  }
  const name = (await readContact(row.userId))?.name?.trim();
  return { identity_id: row.id, kind: 'guardian', label: name || GUARDIAN_FALLBACK_LABEL };
}

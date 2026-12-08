import z from '@dpg/schemas';
import type { FastifyReply } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { authConfig, instance } from '@/config';
import {
  buildEndSessionUrl,
  exchangeCode,
  idTokenClaim,
  idTokenNonce,
  idTokenSid,
  OidcExchangeError,
} from '@/services/auth/oidc_exchange';
import { consumeFlowState, safeAppOrigin } from '@/services/auth/oidc_flow_state';
import {
  BROWSER_COOKIE,
  clearFlowCookie,
  FLOW_COOKIE,
  requestOrigin,
  startLoginFlow,
} from '@/routes/v1/auth/login_flow';
import {
  createSession,
  destroySession,
  destroySessionsForIdpSession,
  newCsrfToken,
  newSessionId,
  readSession,
  safeEqual,
  SESSION_TTL_SECONDS,
} from '@/services/auth/browser_session';
import {
  clearSessionCookie,
  SESSION_COOKIE,
} from '@api/plugins/auth/resolve_browser_session';
import { public_rate_limit } from '@/middleware/public_rate_limit';
import { verifyKeycloakLogoutToken } from '@/utils/keycloak_token';

/**
 * Browser login, run server-side (AUTH-VULN-03/04).
 *
 * The browser only ever holds an opaque httpOnly `sid` cookie; the OIDC code
 * exchange happens here and tokens live in Redis, so no script on the origin
 * can read a token.
 *
 * The API and the UI are not assumed to share an origin (locally :2742 and
 * :3000). The browser origin is carried through the flow and validated against
 * the CORS allowlist (`safeAppOrigin`) before anything is redirected to it.
 * Keycloak must list the API's callback URL as a valid redirect URI for
 * `signals-ui`.
 */

/**
 * Declared so the committed spec matches reality: the two browser-facing
 * routes only ever redirect, and a generated client must not model a 200 body.
 */
const ErrorResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
});

/** A redirect carries no body; declared so the status itself is documented. */
const RedirectResponse = z.null().describe('Redirect (Location header).');

const SessionResponse = z.object({
  authenticated: z.boolean(),
  /** Present only when authenticated; the UI sends it back as `x-csrf-token`. */
  csrfToken: z.string().optional(),
});

const LogoutResponse = z.object({
  /** Where the UI should send the browser to end the Keycloak session too. */
  endSessionUrl: z.string(),
});

/** Unreachable while `keycloak_enabled` is a constant `true`. */
function notEnabled(reply: FastifyReply) {
  return reply.code(404).send({
    error: 'NOT_ENABLED',
    message: 'Browser sessions require AUTH_PROVIDER=keycloak',
  });
}

function cookieOptions() {
  return {
    httpOnly: true,
    // `secure` is not hardcoded: local dev is plain http, and a Secure cookie
    // is silently dropped there, which presents as "login does nothing".
    secure: instance.INSTANCE_ENV !== 'development',
    // Lax, not Strict: login returns from Keycloak via a top-level cross-site
    // GET, and Strict would land the user back logged out. Lax still withholds
    // it from cross-site POSTs; the CSRF token covers the rest.
    sameSite: 'lax' as const,
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  };
}

export const auth_session: FastifyPluginAsyncZod = async (fastify) => {
  // Keycloak posts the back-channel logout token as a form, not JSON.
  fastify.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    }
  );

  /**
   * Starts a login. Redirects to Keycloak; the PKCE verifier stays server-side.
   */
  fastify.route({
    url: '/session/login',
    method: 'GET',
    // Unauthenticated, and each call writes a flow-state key into the shared
    // Redis. Generous enough that a human retrying a login never notices.
    preHandler: public_rate_limit('auth_session_login', 60),
    schema: {
      tags: ['auth'],
      querystring: z.object({
        returnTo: z.string().optional(),
        consentAttempt: z.string().optional(),
        /** The UI's own `window.location.origin`; allowlisted, never trusted. */
        appOrigin: z.string().optional(),
      }),
      response: { 302: RedirectResponse, 404: ErrorResponseSchema },
    },
    handler: async (request, reply) => {
      if (!authConfig.keycloak_enabled) return notEnabled(reply);

      return reply.redirect(
        await startLoginFlow(request, reply, {
          returnTo: request.query.returnTo,
          consentAttempt: request.query.consentAttempt,
          appOrigin: request.query.appOrigin,
        })
      );
    },
  });

  /**
   * Keycloak sends the browser back here. Exchanges the code, opens a session,
   * and redirects to the app — the browser never sees a token.
   */
  fastify.route({
    url: '/session/callback',
    method: 'GET',
    schema: {
      tags: ['auth'],
      querystring: z.object({
        code: z.string().optional(),
        state: z.string().optional(),
        error: z.string().optional(),
      }),
      response: { 302: RedirectResponse, 404: ErrorResponseSchema },
    },
    handler: async (request, reply) => {
      if (!authConfig.keycloak_enabled) return notEnabled(reply);
      const { code, state, error } = request.query;
      // Failed logins land on the sign-in screen, which surfaces `auth_error`.
      // Before the flow is loaded there is no validated app origin, so callers
      // pass `requestOrigin` (allowlisted), never a raw request value.
      const authError = (origin: string) => {
        // The flow cookie is single-use, so every failure exit drops it.
        clearFlowCookie(reply);
        return reply.redirect(`${origin}/auth/login?auth_error=1`);
      };

      // Keycloak reports failures on the redirect rather than as a status, so
      // this is the normal "user cancelled" path, not an exception.
      if (error || !code || !state) {
        request.log.warn({ oidcError: error ?? 'missing code/state' }, 'OIDC callback rejected');
        return authError(requestOrigin(request));
      }

      // Checked before `consumeFlowState`: the flow state is single-use, so a
      // forged callback must not burn a legitimate login still in flight.
      const flowCookie = request.cookies?.[FLOW_COOKIE];
      if (!flowCookie || !safeEqual(flowCookie, state)) {
        request.log.warn(
          { hasFlowCookie: Boolean(flowCookie) },
          'OIDC callback rejected: not bound to the browser that started the flow'
        );
        return authError(requestOrigin(request));
      }

      const flow = await consumeFlowState(state);
      if (!flow) {
        // Unknown or already-used state: an expired flow, or a replayed
        // callback trying to mint a second session from one authorization.
        request.log.warn('OIDC callback with unknown or replayed state');
        return authError(requestOrigin(request));
      }

      let tokens;
      try {
        tokens = await exchangeCode({
          code,
          redirectUri: flow.redirectUri,
          verifier: flow.verifier,
        });
      } catch (err) {
        request.log.error(
          { err: err instanceof OidcExchangeError ? err.message : 'exchange failed' },
          'OIDC code exchange failed'
        );
        return authError(flow.appOrigin);
      }

      // The nonce binds this id token to our authorize request. A missing
      // nonce is a failure, not a pass: we always send one, so `null` means
      // the claim is absent or the token did not parse.
      const returnedNonce = idTokenNonce(tokens.idToken);
      if (returnedNonce === null || returnedNonce !== flow.nonce) {
        request.log.error('OIDC callback: id token nonce did not match the flow');
        return authError(flow.appOrigin);
      }

      // A partner-portal login (started at /sso/login): create the local user
      // and the draft profile here, once per login, rather than on every
      // request. Best-effort — it never fails the login. Lazy-imported so the
      // provisioning/database graph stays out of this route's static imports.
      if (flow.sso) {
        const { completeSsoLogin } = await import('@/services/auth/sso/complete_sso_login');
        const outcome = await completeSsoLogin(flow.sso, tokens.accessToken, request.log);
        // Keycloak logged in someone other than the partner vouched for (e.g.
        // an SSO session left over in this browser): open no session at all.
        if (outcome === 'wrong-account') {
          // End the Keycloak session this login just created, too: left alive,
          // the next partner link in this browser lands in the same wrong
          // account and is refused again, every time.
          const { endKeycloakSession } = await import('@/services/auth/end_browser_session');
          await endKeycloakSession(idTokenClaim(tokens.idToken, 'sid'), request.log);
          clearFlowCookie(reply);
          return reply.redirect(`${flow.appOrigin}/auth/sso/error?reason=session-expired`);
        }
      }

      const sessionId = newSessionId();
      const idpSid = idTokenSid(tokens.idToken);
      await createSession(sessionId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessTokenExp: tokens.accessTokenExp,
        refreshTokenExp: tokens.refreshTokenExp,
        idToken: tokens.idToken,
        csrfToken: newCsrfToken(),
        appOrigin: flow.appOrigin,
        createdAt: Date.now(),
        ...(idpSid ? { idpSid } : {}),
      });

      reply.setCookie(SESSION_COOKIE, sessionId, cookieOptions());
      // The binding has done its job; the flow it pointed at is consumed.
      clearFlowCookie(reply);

      // The UI's callback page owns everything after a session exists:
      // consent resume, wrong-portal detection, first-login landing.
      const landing = new URL('/auth/callback', flow.appOrigin);
      landing.searchParams.set('returnTo', flow.returnTo);
      if (flow.consentAttempt) {
        landing.searchParams.set('consentAttempt', flow.consentAttempt);
      }
      return reply.redirect(landing.toString());
    },
  });

  /**
   * "Am I logged in, and what CSRF token should I send?" — the UI's replacement
   * for reading a token out of storage.
   */
  fastify.route({
    url: '/session',
    method: 'GET',
    schema: {
      tags: ['auth'],
      response: { 200: SessionResponse, 404: ErrorResponseSchema },
    },
    handler: async (request, reply) => {
      if (!authConfig.keycloak_enabled) return notEnabled(reply);
      const sessionId = request.cookies?.[SESSION_COOKIE];
      if (!sessionId) return reply.send({ authenticated: false });

      const session = await readSession(sessionId);
      if (!session) {
        clearSessionCookie(reply);
        return reply.send({ authenticated: false });
      }

      return reply.send({ authenticated: true, csrfToken: session.csrfToken });
    },
  });

  /**
   * Ends the local session and hands back the Keycloak end-session URL, so the
   * SSO session goes too rather than silently logging the user back in.
   *
   * With no session there is no ID token to name a Keycloak session, and
   * Keycloak would only ask the user to confirm, so the user goes straight to
   * the sign-in screen. The UI's origin then comes from the request's `Origin`
   * header, checked against the allowlist.
   */
  fastify.route({
    url: '/session/logout',
    method: 'POST',
    schema: {
      tags: ['auth'],
      response: { 200: LogoutResponse, 404: ErrorResponseSchema },
    },
    handler: async (request, reply) => {
      if (!authConfig.keycloak_enabled) return notEnabled(reply);
      const sessionId = request.cookies?.[SESSION_COOKIE];
      // Read before destroying: the session records which app origin opened it,
      // and that is where Keycloak has to send the user afterwards.
      const session = sessionId ? await readSession(sessionId) : null;
      if (sessionId) await destroySession(sessionId);
      clearSessionCookie(reply);

      const appOrigin =
        session?.appOrigin ?? safeAppOrigin(request.headers.origin, requestOrigin(request));
      // Must be a post-logout URL the realm registers for `signals-ui`;
      // Keycloak matches exactly and refuses anything else.
      const loginUrl = `${appOrigin}/auth/login`;
      if (!session?.idToken) return reply.send({ endSessionUrl: loginUrl });

      return reply.send({
        endSessionUrl: buildEndSessionUrl({
          // Names the session being ended, so Keycloak logs the user out
          // straight away instead of asking them to confirm.
          idToken: session.idToken,
          postLogoutRedirectUri: loginUrl,
        }),
      });
    },
  });

  /**
   * Signs out from Keycloak's error page so a different account can sign in,
   * then returns the browser to the app's sign-in screen.
   *
   * `flow` is the `state` of the refused sign-in. The local session is only
   * ended when that flow is live and was started by this browser: its stored
   * browser value must match this request's browser cookie. A link from
   * another site can name a flow, but only one started in another browser.
   * The flow cookie cannot be the proof, because a second sign-in in the same
   * browser replaces it.
   */
  fastify.route({
    url: '/session/switch',
    method: 'GET',
    preHandler: public_rate_limit('auth_session_switch', 60),
    schema: {
      tags: ['auth'],
      querystring: z.object({
        /** `state` of the refused sign-in, read from Keycloak's error page URL. */
        flow: z.string().optional(),
      }),
      response: { 302: RedirectResponse, 404: ErrorResponseSchema },
    },
    handler: async (request, reply) => {
      if (!authConfig.keycloak_enabled) return notEnabled(reply);
      const { flow } = request.query;
      // The refused sign-in cannot finish, so its single-use state goes now.
      const flowState = flow ? await consumeFlowState(flow) : null;

      const browserCookie = request.cookies?.[BROWSER_COOKIE];
      const ownFlow = Boolean(
        flowState?.browser && browserCookie && safeEqual(flowState.browser, browserCookie)
      );

      let idToken: string | undefined;
      let appOrigin = flowState?.appOrigin;
      const sessionId = request.cookies?.[SESSION_COOKIE];
      if (ownFlow && sessionId) {
        const session = await readSession(sessionId);
        idToken = session?.idToken;
        appOrigin = appOrigin ?? session?.appOrigin;
        await destroySession(sessionId);
        clearSessionCookie(reply);
      }

      return reply.redirect(
        buildEndSessionUrl({
          idToken,
          postLogoutRedirectUri: `${appOrigin ?? requestOrigin(request)}/auth/login`,
        })
      );
    },
  });

  /**
   * Keycloak's back-channel logout: called server to server when a Keycloak
   * session ends, so the browser sessions opened under it end at once rather
   * than when their access token runs out.
   *
   * Not rate-limited: Keycloak calls it from one address in bursts when many
   * sessions end, and nothing happens without a correctly signed token.
   */
  fastify.route({
    url: '/session/backchannel-logout',
    method: 'POST',
    schema: {
      tags: ['auth'],
      consumes: ['application/x-www-form-urlencoded'],
      body: z.object({ logout_token: z.string().min(1) }),
      response: {
        200: z.null().describe('The sessions were ended.'),
        400: ErrorResponseSchema,
        404: ErrorResponseSchema,
        503: ErrorResponseSchema,
      },
    },
    handler: async (request, reply) => {
      if (!authConfig.keycloak_enabled) return notEnabled(reply);
      reply.header('cache-control', 'no-store');

      const verified = await verifyKeycloakLogoutToken(request.body.logout_token);
      if (!verified.ok) {
        request.log.warn(
          { code: verified.code, reason: verified.message },
          'Back-channel logout rejected'
        );
        return reply.code(verified.code === 'TOKEN_INVALID' ? 400 : 503).send({
          error: verified.code,
          message: 'The logout token was not accepted',
        });
      }

      const ended = await destroySessionsForIdpSession(verified.sid);
      request.log.info({ ended }, 'Back-channel logout ended browser sessions');
      return reply.code(200).send(null);
    },
  });
};

import type { FastifyReply, FastifyRequest } from 'fastify';
import { authConfig } from '@/config';
import { sendProblem } from '@/utils/problem';

/**
 * The voice fence (#1050). A voice bot is a service caller whose verified
 * principal is in `VOICE_CLIENT_IDS`. It may call only the routes that set
 * `config.voice_allowed`, and on those only for the caller's own profiles
 * (`middleware/voice_fence.ts`).
 *
 * `VOICE_FENCE_MODE` rolls it out: `off` skips every check, `log` logs each
 * would-be refusal as `voice_fence_would_refuse` and lets the request through,
 * `enforce` refuses. The per-minute limit refuses in `log` and `enforce`.
 */

/** A refusal the fence would answer, as an RFC 9457 problem. */
export interface VoiceRefusal {
  status: number;
  code: string;
  message: string;
}

// Requests already marked or already gated. `auth_middleware` can run twice
// on one request (group hook plus route preHandler); the lookup and the log
// line happen once.
const marked = new WeakSet<FastifyRequest>();
const gated = new WeakSet<FastifyRequest>();

/**
 * Sets `request.voice_caller` when the verified service principal is a voice
 * bot. A no-op when the fence is off or no voice client is listed.
 */
export async function markVoiceCaller(request: FastifyRequest): Promise<void> {
  if (marked.has(request)) return;
  marked.add(request);
  delete request.voice_caller;
  if (authConfig.voice_fence_mode === 'off' || authConfig.voice_client_ids.length === 0) return;
  // Loaded on first use: it reaches the database, and auth_middleware (which
  // imports this module) is loaded by every route test.
  const { resolveServicePrincipal } = await import('@/utils/service_principal');
  const principal = await resolveServicePrincipal(request);
  if (principal !== null && authConfig.voice_client_ids.includes(principal)) {
    request.voice_caller = { principal };
  }
}

/**
 * Answers a refusal in `enforce` mode. In `log` mode it logs the refusal
 * (code, principal, route; never the caller's number) and returns
 * `undefined`, so the request goes on.
 */
export function refuseVoice(
  request: FastifyRequest,
  reply: FastifyReply,
  refusal: VoiceRefusal,
): FastifyReply | undefined {
  if (authConfig.voice_fence_mode === 'enforce') {
    return sendProblem(request, reply, refusal.status, refusal.code, refusal.message);
  }
  request.log.warn(
    {
      voice_fence: refusal.code,
      principal: request.voice_caller?.principal,
      method: request.method,
      route: request.routeOptions?.url,
    },
    'voice_fence_would_refuse',
  );
  return undefined;
}

/**
 * Deny by default: a voice caller reaches only routes with
 * `config.voice_allowed`; any other is 403 `VOICE_ROUTE_NOT_ALLOWED`. Called
 * by `auth_middleware` once a service credential is verified.
 */
export async function voiceRouteGate(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | undefined> {
  await markVoiceCaller(request);
  if (!request.voice_caller || gated.has(request)) return undefined;
  gated.add(request);
  if (request.routeOptions?.config?.voice_allowed === true) return undefined;
  return refuseVoice(request, reply, {
    status: 403,
    code: 'VOICE_ROUTE_NOT_ALLOWED',
    message: 'A voice caller may not call this route',
  });
}

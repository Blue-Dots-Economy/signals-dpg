import z from '@dpg/schemas';
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import { narrowed_rate_limit } from '@/middleware/public_rate_limit';

/**
 * Permissions a route may name. The names follow aggregator-dpg's permission
 * sets where the meaning is the same; the OPA policy maps them to roles.
 */
export const CAPABILITIES = [
  'orgs.onboard',
  'profiles.onboard',
  'profiles.view',
  'profiles.view_pii',
  'profiles.export',
  'profiles.verify',
  'profiles.move',
  'network.administer',
] as const;

/**
 * Who may call a route.
 *
 * - `capability`: a caller acting for an org that holds the permission.
 * - `owner` + `capability`: the signed-in owner of the record, or a caller
 *   acting for an org that holds the permission; the route checks ownership
 *   or custody (`services/authz/caller.ts`).
 * - `narrowed_service`: a service client in `SERVICE_NARROWED_CLIENT_IDS` may
 *   call the route too. Those clients may call no route without it.
 * - `signed_in`: any authenticated caller (user session, bearer token or API key).
 * - `service`: a service caller only (bearer service token or API key).
 * - `peer`: another Signals instance, through the peer instance guard.
 * - `voice`: a voice bot's own key, on `/api/v1/voice` only. Every route there
 *   must declare it, and gets the voice checks (`middleware/voice_checks.ts`).
 * - `public`: anyone. The route may still check its own input (a signed logout
 *   token, an OTP) and rate limits apply.
 */
export const RouteAccessSchema = z.union([
  z.object({ capability: z.enum(CAPABILITIES) }).strict(),
  z
    .object({
      owner: z.literal(true),
      capability: z.enum(CAPABILITIES),
      narrowed_service: z.literal(true).optional(),
    })
    .strict(),
  z.object({ capability: z.enum(CAPABILITIES), narrowed_service: z.literal(true) }).strict(),
  z.object({ access: z.enum(['signed_in', 'service', 'peer', 'voice', 'public']) }).strict(),
]);

export type RouteAccess = z.infer<typeof RouteAccessSchema>;
export type Capability = (typeof CAPABILITIES)[number];

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Who may call this route; required on every route. */
    rbac?: RouteAccess;
    /**
     * Answers a cookie session that has not yet chosen which of its sign-in's
     * identities to act as (no `request.user`); every other route gets 409
     * `IDENTITY_CHOICE_REQUIRED` then.
     */
    identity_choice_allowed?: true;
    /**
     * Answers a cookie session acting for a child (`request.subject_scope`).
     * Every other route refuses one with 403 `SESSION_SCOPE_NOT_ALLOWED`.
     * The route also gets the guardian OTP gate (`scoped_write_gate`).
     */
    subject_scope_allowed?: true;
    /**
     * Checks a child session's request before the guardian code is sent, after
     * the target check: a refusal here costs no code. Answers the refusal, or
     * null to go on.
     */
    scoped_precheck?: (
      request: FastifyRequest,
    ) => Promise<{ status: number; error: string; message: string; current_version?: number } | null>;
    /**
     * Answers a voice bot (`VOICE_CLIENT_IDS`, #1050). Every other route
     * refuses one with 403 `VOICE_ROUTE_NOT_ALLOWED`. The route also gets the
     * voice fence (`middleware/voice_fence.ts`).
     */
    voice_allowed?: true;
  }
}

export interface RouteRule {
  /** Set when the route acts for an org; `undefined` on an `access` rule. */
  capability?: Capability;
  owner: boolean;
  narrowedService: boolean;
}

/**
 * The route's `config.rbac`, read for the auth checks. A missing or invalid
 * declaration gives no capability and neither flag, so it is refused wherever
 * a capability is needed.
 */
export function routeRule(request: FastifyRequest): RouteRule {
  const parsed = RouteAccessSchema.safeParse(request.routeOptions?.config?.rbac);
  if (!parsed.success || !('capability' in parsed.data)) {
    return { owner: false, narrowedService: false };
  }
  const rule = parsed.data;
  return {
    capability: rule.capability,
    owner: 'owner' in rule,
    narrowedService: 'narrowed_service' in rule && rule.narrowed_service === true,
  };
}

/** Routes owned by plugins (API reference, CORS preflight), which declare nothing. */
const isPluginRoute = (url: string, methods: string[]): boolean =>
  url.startsWith('/api/reference') || (url === '*' && methods.every((m) => m === 'OPTIONS'));

/**
 * Checks a route's `config.rbac` declaration.
 *
 * @throws {Error} When the declaration is missing or invalid, so startup fails.
 */
export function assertRouteAccess(route: RouteOptions): void {
  const url = route.url ?? '';
  const methods = [route.method].flat().map(String);
  // A HEAD twin answers the same lookup as its GET, so it gets the fence too.
  if (route.config?.voice_allowed === true) attachVoiceFence(route, methods);
  const isVoiceRoute = `${url}/`.startsWith(VOICE_PREFIX);
  if (isVoiceRoute) attachVoiceChecks(route);
  if (methods.every((m) => m === 'HEAD') || isPluginRoute(url, methods)) return;
  const where = `${methods.join(',')} ${url}`;
  const decl: unknown = route.config?.rbac;
  if (decl === undefined) {
    throw new Error(`route ${where} has no config.rbac declaration`);
  }
  const parsed = RouteAccessSchema.safeParse(decl);
  if (!parsed.success) {
    throw new Error(`route ${where} has an invalid config.rbac declaration`);
  }
  if (isVoiceRoute !== ('access' in parsed.data && parsed.data.access === 'voice')) {
    throw new Error(`route ${where}: access 'voice' goes with ${VOICE_PREFIX}, and only there`);
  }
  if ('narrowed_service' in parsed.data) attachNarrowedRateLimit(route);
  if (route.config?.subject_scope_allowed === true) attachScopedWriteGate(route);
}

const VOICE_PREFIX = '/api/v1/voice/';

/**
 * Every voice route signs the bot in before the body is read, then checks the
 * caller before validation, which drops the caller's number from the input.
 * Runs twice on a GET's route options, once for its HEAD twin.
 */
function attachVoiceChecks(route: RouteOptions): void {
  const onRequest = [route.onRequest ?? []].flat();
  if (onRequest.includes(voiceSignIn)) return;
  route.onRequest = [voiceSignIn, ...onRequest];
  route.preValidation = [voiceCaller, ...[route.preValidation ?? []].flat()];
}

// Loaded on first use, like the scoped write gate.
async function voiceSignIn(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { voice_sign_in } = await import('@/middleware/voice_checks');
  await voice_sign_in(request, reply);
}

async function voiceCaller(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { voice_caller_check } = await import('@/middleware/voice_checks');
  await voice_caller_check(request, reply);
}

/**
 * Every route open to a voice bot gets the voice fence last in its
 * preHandler chain, and a read gets the filter of its listed profiles.
 */
function attachVoiceFence(route: RouteOptions, methods: string[]): void {
  const existing = route.preHandler === undefined ? [] : [route.preHandler].flat();
  route.preHandler = [...existing, voiceFence];
  if (methods.includes('GET')) {
    const onSend = route.onSend === undefined ? [] : [route.onSend].flat();
    route.onSend = [...onSend, voiceFenceOnSend];
  }
}

// Loaded on first use, like the scoped write gate.
async function voiceFence(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { voice_fence_preHandler } = await import('@/middleware/voice_fence');
  await voice_fence_preHandler(request, reply);
}

async function voiceFenceOnSend(request: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> {
  const { voice_fence_onSend } = await import('@/middleware/voice_fence');
  return voice_fence_onSend(request, reply, payload);
}

/**
 * Every route open to a child session gets the guardian OTP gate on its
 * writes, last in its preHandler chain so it runs after auth.
 */
function attachScopedWriteGate(route: RouteOptions): void {
  const existing = route.preHandler === undefined ? [] : [route.preHandler].flat();
  route.preHandler = [...existing, scopedWriteGate];
}

// Loaded on first use: the gate reaches Redis and the database, which this
// module (imported by every route test) must not pull in at import time.
async function scopedWriteGate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { scoped_write_gate } = await import('@/services/authz/scoped_write_gate');
  await scoped_write_gate(request, reply);
}

/**
 * Every `narrowed_service` route gets the per-org limit for narrowed callers,
 * last in its preHandler chain so it runs after auth and acting_org.
 */
function attachNarrowedRateLimit(route: RouteOptions): void {
  const existing = route.preHandler === undefined ? [] : [route.preHandler].flat();
  route.preHandler = [...existing, narrowed_rate_limit()];
}

/**
 * Refuses to register any later route without a valid access declaration, and
 * adds the narrowed-caller rate limit to `narrowed_service` routes.
 */
export function registerRouteAccess(app: FastifyInstance): void {
  app.addHook('onRoute', assertRouteAccess);
}

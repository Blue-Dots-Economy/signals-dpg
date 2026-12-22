import z from '@dpg/schemas';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { Capability } from '@/plugins/route_access';
import { callerChannel } from './caller_channel';
import { queryOpa } from './opa_client';

export type CapabilityDecision =
  | { kind: 'decision'; allow: boolean; reasons: string[]; mode: 'log' | 'enforce' }
  | { kind: 'unavailable'; reason: string };

export interface CapabilityInput {
  roles: string[];
  capability: Capability;
}

// A missing `result` means OPA has no bundle loaded yet.
const DecisionResponseSchema = z.object({
  result: z.object({
    allow: z.boolean(),
    reasons: z.array(z.string()),
    mode: z.enum(['log', 'enforce']),
  }),
});

/**
 * Asks the OPA sidecar whether `roles` hold `capability`, through the
 * `signals.decision` rule in the bundle aggregator-dpg serves. Never throws:
 * anything other than a well-formed decision is `unavailable`, which the
 * caller refuses.
 */
export async function checkCapability(
  input: CapabilityInput,
  log: FastifyBaseLogger,
): Promise<CapabilityDecision> {
  const reply = await queryOpa(
    {
      method: 'POST',
      path: '/v1/data/signals/decision',
      body: { input: { roles: input.roles, capability: input.capability } },
      logPrefix: 'opa_decision',
    },
    log,
  );
  if (reply.kind === 'unavailable') return reply;
  const parsed = DecisionResponseSchema.safeParse(reply.body);
  if (!parsed.success) {
    log.error('opa_decision_malformed');
    return { kind: 'unavailable', reason: 'malformed result' };
  }
  return { kind: 'decision', ...parsed.data.result };
}

export type CapabilityOutcome = 'ok' | 'refused' | 'unavailable';

type ForwardedUser = NonNullable<FastifyRequest['forwarded_user']>;

/**
 * Whether a forwarded coordinator's roles hold `capability` (#1052). A
 * log-mode deny is logged and allowed; an enforced deny is `refused`; no
 * usable answer is `unavailable`, which the caller refuses. Logs carry the
 * subject and role count only, never contact details.
 */
export async function checkForwardedCapability(
  forwarded: ForwardedUser,
  capability: Capability,
  log: FastifyBaseLogger,
): Promise<CapabilityOutcome> {
  const decision = await checkCapability({ roles: forwarded.roles, capability }, log);
  if (decision.kind === 'unavailable') return 'unavailable';
  if (decision.allow) return 'ok';
  if (decision.mode === 'log') {
    log.warn(
      {
        capability,
        roles_count: forwarded.roles.length,
        reasons: decision.reasons,
        forwarded_sub: forwarded.sub,
      },
      'capability_check_would_refuse',
    );
    return 'ok';
  }
  log.info(
    { capability, roles_count: forwarded.roles.length, reasons: decision.reasons },
    'capability_check_refused',
  );
  return 'refused';
}

/**
 * A second capability checked inside a handler, after the route's own. A
 * forwarded coordinator is asked about through OPA, as on the route check; a
 * service caller is not checked there either, so it passes. An owner holds no
 * org capability, and a narrowed service client reads nothing, so both are
 * refused.
 */
export async function requireCapability(
  request: FastifyRequest,
  capability: Capability,
): Promise<CapabilityOutcome> {
  const channel = callerChannel(request);
  if (channel === 'service') return 'ok';
  if (channel !== 'forwarded' || !request.forwarded_user) return 'refused';
  return checkForwardedCapability(request.forwarded_user, capability, request.log);
}

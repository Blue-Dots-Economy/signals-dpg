import z from '@dpg/schemas';
import type { FastifyBaseLogger } from 'fastify';
import type { Capability } from '@/plugins/route_access';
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

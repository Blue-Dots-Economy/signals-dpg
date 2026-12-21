import z from '@dpg/schemas';
import type { FastifyBaseLogger } from 'fastify';
import { opaConfig } from '@/config';
import type { Capability } from '@/plugins/route_access';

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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opaConfig.timeout_ms);
  try {
    const response = await fetch(`${opaConfig.url}/v1/data/signals/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: { roles: input.roles, capability: input.capability } }),
      signal: controller.signal,
      // A redirect could point the decision at another server; never follow one.
      redirect: 'error',
    });
    if (!response.ok) {
      log.error({ status: response.status }, 'opa_decision_failed');
      return { kind: 'unavailable', reason: `status ${response.status}` };
    }
    const parsed = DecisionResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      log.error('opa_decision_malformed');
      return { kind: 'unavailable', reason: 'malformed result' };
    }
    return { kind: 'decision', ...parsed.data.result };
  } catch (err) {
    if (controller.signal.aborted) {
      log.error({ timeout_ms: opaConfig.timeout_ms }, 'opa_decision_timeout');
      return { kind: 'unavailable', reason: 'timeout' };
    }
    log.error({ err }, 'opa_decision_unreachable');
    return { kind: 'unavailable', reason: 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

import type { FastifyRequest } from 'fastify';
import z from '@dpg/schemas';
import { resolveProviderServiceName } from '@/notifications/resolve_owner';
import { readActionSides } from '@/services/actions/action_sides';
import { readItemById } from '@/services/items/item_list_query';
import { childHoldsAction } from './scoped_target';
import type { GuardianOtpScenario, GuardianOtpVariables } from '@/services/guardian_otp';

/**
 * What the guardian's code approves, for the message they receive. An action
 * write names the action and the other side's profile (the provider name the
 * guardian sees on every other action OTP); anything else, or an action this
 * cannot describe, keeps the code-only message.
 */
export interface ScopedWriteMessage {
  scenario: GuardianOtpScenario;
  variables: GuardianOtpVariables;
}

const ACTIONS_ROUTE = '/api/v1/actions';
const SIGN_OFF_ROUTE = '/api/v1/guardian-sign-offs';
const SignOffTarget = z.looseObject({ item_id: z.string().min(1) });

const NewAction = z.looseObject({
  action_type: z.string().min(1),
  target_item: z.looseObject({ item_id: z.string().min(1), item_network: z.string().min(1) }),
});
const StatusChangeEntry = z.looseObject({ action_id: z.string().min(1) });
const ActionIdParams = z.looseObject({ action_id: z.string().min(1) });

/** One action to describe: its type, stage and the other side's profile. */
interface Described {
  actionType: string;
  stage: 'initiate' | 'accept';
  other: { item_id: string; network: string };
}

async function describeActions(request: FastifyRequest, guardianId: string): Promise<Described[] | null> {
  const route = request.routeOptions?.url ?? '';
  const writes = request.method === 'POST' || request.method === 'PATCH';
  if (!writes || !route.startsWith(ACTIONS_ROUTE)) return null;
  const body: unknown = request.body;

  if (request.method === 'POST' && route === ACTIONS_ROUTE) {
    const entries = Array.isArray(body) ? body : [body];
    const parsed = entries.map((e) => NewAction.safeParse(e));
    if (parsed.length === 0 || parsed.some((p) => !p.success)) return null;
    return parsed.flatMap((p) =>
      p.success
        ? [{
            actionType: p.data.action_type,
            stage: 'initiate' as const,
            other: { item_id: p.data.target_item.item_id, network: p.data.target_item.item_network },
          }]
        : [],
    );
  }

  const ids = statusChangeIds(route, request.params, body);
  if (ids.length === 0) return null;
  const rows = await readActionSides(ids);
  if (rows.length !== new Set(ids).size) return null;
  // Only the child's own actions are described; anything else gets the code-only message.
  const identityId = request.subject_scope?.identity_id;
  if (identityId === undefined) return null;
  const held = await Promise.all(rows.map((r) => childHoldsAction(r, guardianId, identityId)));
  if (held.includes(false)) return null;
  // The other side is the one the guardian's account does not own.
  return rows.map((r) => ({
    actionType: r.action_type,
    stage: 'accept' as const,
    other: r.source.owner === guardianId ? r.target : r.source,
  }));
}

export async function scopedWriteMessage(
  request: FastifyRequest,
  guardianId: string,
  parentName: string | null,
): Promise<ScopedWriteMessage> {
  const generic: ScopedWriteMessage = { scenario: { kind: 'scoped_write' }, variables: {} };
  const parentVars: GuardianOtpVariables = parentName ? { parentName } : {};
  // A profile sign-off is the "your ward wants to create a profile" message,
  // as the precreate route sent it.
  if (request.method === 'POST' && request.routeOptions?.url === SIGN_OFF_ROUTE) {
    const target = SignOffTarget.safeParse(request.body);
    const item = target.success ? await readItemById(target.data.item_id) : null;
    return item?.created_by === guardianId
      ? { scenario: { kind: 'profile' }, variables: { ...parentVars, domain: item.item_domain } }
      : generic;
  }
  const described = await describeActions(request, guardianId);
  const first = described?.[0];
  if (!described || !first) return generic;
  const names = await Promise.all(described.map((d) => resolveProviderServiceName(d.other.item_id, d.other.network)));
  const parent: GuardianOtpVariables = parentName ? { parentName } : {};
  if (described.length === 1) {
    const providerOrgName = names[0];
    return {
      scenario: { kind: 'action', actionType: first.actionType, stage: first.stage },
      variables: providerOrgName ? { ...parent, providerOrgName } : parent,
    };
  }
  return {
    scenario: {
      kind: 'action_bulk',
      actionType: first.actionType,
      stage: first.stage,
      providerOrgNames: [...new Set(names.filter((n): n is string => Boolean(n)))],
      // blue_dot uses "jobs" copy, as on the action gate's own batch OTP.
      jobs: first.other.network === 'blue_dot',
    },
    variables: parent,
  };
}

/** The action ids a status-change request names: the path one, or each body entry's. */
function statusChangeIds(route: string, params: unknown, body: unknown): string[] {
  if (route === `${ACTIONS_ROUTE}/:action_id/status` || route === `${ACTIONS_ROUTE}/:action_id`) {
    const p = ActionIdParams.safeParse(params);
    return p.success ? [p.data.action_id] : [];
  }
  return (Array.isArray(body) ? body : []).flatMap((e) => {
    const p = StatusChangeEntry.safeParse(e);
    return p.success ? [p.data.action_id] : [];
  });
}

import type { FastifyRequest } from 'fastify';
import z from '@dpg/schemas';
import { readActionSides, type ActionSides } from '@/services/actions/action_sides';
import { assertCustody, resolveCaller } from '@/services/authz/caller';
import { readItemById } from '@/services/items/item_list_query';
import { isSubjectProfile } from './subject_scope';

export interface TargetRefusal {
  status: 403 | 404 | 503;
  error: string;
  message: string;
}

const ITEM_NOT_FOUND: TargetRefusal = {
  status: 404,
  error: 'ITEM_NOT_FOUND',
  message: 'No profile with this key exists on this instance.',
};
const ACTION_NOT_FOUND: TargetRefusal = {
  status: 404,
  error: 'ACTION_NOT_FOUND',
  message: 'Action does not exist on this instance',
};
const PERMISSIONS_UNAVAILABLE: TargetRefusal = {
  status: 503,
  error: 'PERMISSIONS_UNAVAILABLE',
  message: 'Permissions could not be checked; try again shortly.',
};

const ItemParam = z.looseObject({ item_id: z.string().min(1) });
const ActionParam = z.looseObject({ action_id: z.string().min(1) });
const NewActionSource = z.looseObject({ source_item: z.looseObject({ item_id: z.string().min(1) }) });
const BodyItem = z.looseObject({ item_id: z.string().min(1).optional() });

/** Consent routes that name their profile as `item_id` in an object body (#1061). */
const CONSENT_ROUTES = new Set(['/api/v1/consent-records', '/api/v1/guardian-sign-offs']);

/**
 * Whether a child session holds an action: one side is the guardian's profile
 * whose `subject` row names the child's identity row.
 */
export async function childHoldsAction(row: ActionSides, guardianId: string, identityId: string): Promise<boolean> {
  for (const side of [row.source, row.target]) {
    if (side.owner === guardianId && (await isSubjectProfile(side.item_id, identityId))) return true;
  }
  return false;
}

async function itemRefusal(request: FastifyRequest, itemId: string): Promise<TargetRefusal | null> {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') return ITEM_NOT_FOUND;
  const row = await readItemById(itemId);
  if (!row) return ITEM_NOT_FOUND;
  const custody = await assertCustody(caller, row, request.log);
  if (custody === 'unavailable') return PERMISSIONS_UNAVAILABLE;
  return custody === 'ok' ? null : ITEM_NOT_FOUND;
}

/**
 * The refusal the route would give when a child session names a record it
 * does not hold, checked before any guardian code is sent, so a sibling's or
 * unknown id gets the same 404 and the guardian gets no message. Requests that
 * name their records in a batch are left to the route, which refuses each
 * entry it does not hold.
 */
export async function checkScopedTarget(request: FastifyRequest): Promise<TargetRefusal | null> {
  const identityId = request.subject_scope?.identity_id;
  if (identityId === undefined) return null;

  const item = ItemParam.safeParse(request.params);
  if (item.success) return itemRefusal(request, item.data.item_id);

  const action = ActionParam.safeParse(request.params);
  if (action.success) {
    const [row] = await readActionSides([action.data.action_id]);
    if (!row || !(await childHoldsAction(row, request.user.id, identityId))) return ACTION_NOT_FOUND;
    return null;
  }

  if (request.method === 'POST' && request.routeOptions?.url === '/api/v1/actions' && !Array.isArray(request.body)) {
    const source = NewActionSource.safeParse(request.body);
    if (source.success) return itemRefusal(request, source.data.source_item.item_id);
  }

  if (request.method === 'POST' && CONSENT_ROUTES.has(request.routeOptions?.url ?? '') && !Array.isArray(request.body)) {
    const body = BodyItem.safeParse(request.body);
    if (body.success && body.data.item_id !== undefined) return itemRefusal(request, body.data.item_id);
    if (body.success && request.routeOptions?.url === '/api/v1/consent-records') {
      return {
        status: 403,
        error: 'SUBJECT_SCOPE_FORBIDDEN',
        message: "Account consent is given by the account holder, not in a child's session.",
      };
    }
  }
  return null;
}

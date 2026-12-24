import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { action_events, item_actions, items } from '@dpg/database';
import z, {
  ActionReadResponseSchema,
  GetActionParamsSchema,
  GetActionQuerySchema,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
  type GetActionQuery,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { pii_reveal_audit } from '@api/db/postgres/schema';
import { assertCustody, resolveCaller, type Caller, type CustodyCheck } from '@/services/authz/caller';
import { isSubjectProfile } from '@/services/authz/subject_scope';
import { isMinorProfile } from '@/services/minor_profile';
import { buildActionView, type ActionViewRow } from '@/services/actions/action_view';
import { normalizeDates, resolveActionContact } from '@/services/actions/action_contact';
import { accountsErrorHandler, PERMISSIONS_UNAVAILABLE, sendRefusal, type Refusal } from '../accounts/_account_access';
import { revealRefusal } from '../item/_item_read';

type GetActionRequest = FastifyRequest<{
  Params: { action_id: string };
  Querystring: GetActionQuery;
}>;

const ACTION_NOT_FOUND: Refusal = {
  status: 404,
  error: 'ACTION_NOT_FOUND',
  message: 'No action with this id is visible to the caller.',
};

const CONTACT_NOT_REVEALABLE: Refusal = {
  status: 403,
  error: 'CONTACT_NOT_REVEALABLE',
  message: "The counterparty's contact is not available at this action status.",
};

/**
 * GET /api/v1/actions/{action_id} (X5, signals-dpg#1060): one action, for a
 * caller who acts from either side (the owner of the profile, or an org
 * holding it in custody; never an org through a minor's profile).
 * `reveal=contact` returns the counterparty's profile with its private fields
 * under the rules of `GET /action/{id}/contact-details`, audited fail-closed.
 */
export const get_action: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '/:action_id',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    schema: {
      operationId: 'getAction',
      tags: ['actions'],
      summary: 'Read one action; its events, counterparty and contact on request',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      params: GetActionParamsSchema,
      querystring: GetActionQuerySchema,
      response: {
        200: ActionReadResponseSchema,
        304: z.null().describe('Not modified: the If-None-Match ETag is current.'),
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemOrLegacyResponse,
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        501: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: getActionHandler,
  });
};

async function getActionHandler(request: GetActionRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }
  const [action] = await db
    .select()
    .from(item_actions)
    .where(eq(item_actions.action_id, request.params.action_id))
    .limit(1);
  if (!action) return sendRefusal(request, reply, ACTION_NOT_FOUND);

  const [source, target] = await Promise.all([
    sideHeld(caller, action, 'source', request.log),
    sideHeld(caller, action, 'target', request.log),
  ]);
  if (source !== 'ok' && target !== 'ok') {
    return sendRefusal(request, reply, [source, target].includes('unavailable') ? PERMISSIONS_UNAVAILABLE : ACTION_NOT_FOUND);
  }
  const sides = { source: source === 'ok', target: target === 'ok' };

  const reveal = request.query.reveal ?? [];
  const include = request.query.include ?? [];
  const refusal = await revealRefusal(request, caller, reveal.length > 0 ? ['contact'] : []);
  if (refusal) return sendRefusal(request, reply, refusal);

  const body = await actionBody(action, caller, sides, include, request.log);

  if (reveal.length === 0) {
    const etag = `"${createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 32)}"`;
    reply.header('etag', etag);
    reply.header('cache-control', 'private, no-cache');
    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) return reply.code(304).send();
    return reply.code(200).send(body);
  }

  return sendWithContact(request, reply, { action, body, sides, caller });
}

/** The action as the route answers it, with the asked-for extras. */
async function actionBody(
  action: ActionViewRow,
  caller: Caller,
  sides: { source: boolean; target: boolean },
  include: string[],
  log: FastifyBaseLogger,
) {
  const view = await buildActionView([action], {
    sidesOf: () => sides,
    revealPrivateNames: caller.kind === 'owner',
    facets: [],
    log,
  });
  await view.resolveRevealStatuses([action]);
  const [counterparty, events] = await Promise.all([
    include.includes('counterparty') ? view.counterpartyFor(action) : Promise.resolve(undefined),
    include.includes('events') ? actionEvents(action, caller) : Promise.resolve(undefined),
  ]);
  return {
    ...action,
    source_item_name: view.displayName(action.source_item_id, action.action_id, action.action_status),
    target_item_name: view.displayName(action.target_item_id, action.action_id, action.action_status),
    ownership_roles: view.ownershipRoles(action),
    distance_m: view.distanceFor(action),
    ...(counterparty === undefined ? {} : { counterparty }),
    ...(events === undefined ? {} : { events }),
  };
}

type ActionBody = Awaited<ReturnType<typeof actionBody>>;

/** Answers a reveal read: the counterparty's contact, audited, or why not. */
async function sendWithContact(
  request: GetActionRequest,
  reply: FastifyReply,
  ctx: { action: ActionViewRow; body: ActionBody; sides: { source: boolean; target: boolean }; caller: Caller },
) {
  const { action, body, sides, caller } = ctx;
  // The viewer's side: the one held (the receiving side when both are).
  const viewerSide = sides.target ? 'target' : 'source';
  const otherId = viewerSide === 'target' ? action.source_item_id : action.target_item_id;
  // An org never reads a minor's profile, so it never reveals a minor's contact.
  if (caller.kind === 'org' && (await isMinorItem(action, viewerSide === 'target' ? 'source' : 'target'))) {
    return sendRefusal(request, reply, CONTACT_NOT_REVEALABLE);
  }
  const outcome = await resolveActionContact(action, viewerSide, request.user.id, request.log);
  reply.header('cache-control', 'private, no-store');
  switch (outcome.kind) {
    case 'cross_instance':
      return sendRefusal(request, reply, {
        status: 501,
        error: 'CROSS_INSTANCE_REVEAL_NOT_SUPPORTED',
        message: 'Reveal for cross-instance actions is not yet supported',
      });
    case 'other_missing':
      return sendRefusal(request, reply, {
        status: 404,
        error: 'ITEM_NOT_FOUND',
        message: 'The counterparty profile is missing on this instance.',
      });
    case 'interaction_unresolved':
      return sendRefusal(request, reply, {
        status: 500,
        error: 'INTERNAL_ERROR',
        message: 'Failed to resolve the action interaction.',
      });
    case 'not_revealable':
      return sendRefusal(request, reply, CONTACT_NOT_REVEALABLE);
    case 'retired':
    case 'masked':
      return reply.code(200).send({
        ...body,
        contact: {
          revealed: false,
          reveal_blocked_reason: outcome.kind === 'retired' ? 'retired' : outcome.reason,
          item: normalizeDates(outcome.item),
        },
      });
    case 'revealed': {
      // Nothing is revealed unaudited, as on the item reads. An item with no
      // owner cannot be audited, so it is refused too.
      const audit = outcome.audit;
      try {
        if (audit === null) throw new Error('the revealed item has no owner');
        await db.transaction(async (tx) => {
          await tx.insert(pii_reveal_audit).values(audit);
        });
      } catch (err) {
        request.log.error(
          { err, action_id: action.action_id, revealed_item_id: otherId },
          'Failed to write pii_reveal_audit row; refusing the reveal',
        );
        return sendRefusal(request, reply, {
          status: 500,
          error: 'REVEAL_AUDIT_FAILED',
          message: 'The reveal could not be recorded, so nothing was revealed.',
        });
      }
      request.log.info(
        { operation: 'actions.read.reveal', action_id: action.action_id, forwarded_sub: request.forwarded_user?.sub },
        'action contact revealed',
      );
      return reply.code(200).send({
        ...body,
        contact: { revealed: true, item: normalizeDates(outcome.item) },
      });
    }
  }
}

/**
 * Whether the caller acts from one side of the action: an owner owns its
 * profile (a child session only a profile linked to the child); an org
 * holds it in custody and it is not a minor's.
 */
async function sideHeld(
  caller: Caller,
  action: ActionViewRow,
  side: 'source' | 'target',
  log: FastifyBaseLogger,
): Promise<CustodyCheck> {
  if (caller.kind === 'owner') {
    const owner = side === 'source' ? action.source_item_owner : action.target_item_owner;
    if (owner !== caller.account_id) return 'not_found';
    if (caller.subject_identity_id === undefined) return 'ok';
    const itemId = side === 'source' ? action.source_item_id : action.target_item_id;
    return (await isSubjectProfile(itemId, caller.subject_identity_id)) ? 'ok' : 'not_found';
  }
  const row = await sideItem(action, side);
  if (!row || isMinorProfile(row)) return 'not_found';
  return assertCustody(caller, row, log);
}

async function sideItem(action: ActionViewRow, side: 'source' | 'target') {
  const key =
    side === 'source'
      ? { network: action.source_item_network, domain: action.source_item_domain, id: action.source_item_id }
      : { network: action.target_item_network, domain: action.target_item_domain, id: action.target_item_id };
  const [row] = await db
    .select({
      created_by: items.created_by,
      custodian_org_id: items.custodian_org_id,
      subject_birth_year: items.subject_birth_year,
    })
    .from(items)
    .where(and(eq(items.item_network, key.network), eq(items.item_domain, key.domain), eq(items.item_id, key.id)))
    .limit(1);
  return row;
}

async function isMinorItem(action: ActionViewRow, side: 'source' | 'target'): Promise<boolean> {
  const row = await sideItem(action, side);
  return row !== undefined && isMinorProfile(row);
}

/**
 * The action's events. An org or service caller never gets the location
 * snapshots: no reveal on this route unlocks them, and a side may be a minor's
 * profile. Owners get them, as on `/event/fetch`.
 */
async function actionEvents(action: ActionViewRow, caller: Caller) {
  const rows = await db
    .select()
    .from(action_events)
    .where(
      and(
        eq(action_events.partition_network, action.partition_network),
        eq(action_events.action_type, action.action_type),
        eq(action_events.action_id, action.action_id),
      ),
    )
    .orderBy(asc(action_events.update_count));
  if (caller.kind === 'owner') return rows;
  return rows.map(({ source_item_locations: _source, target_item_locations: _target, ...event }) => event);
}

/** Weak comparison (RFC 9110 13.1.2): any listed tag, `W/` or not, or `*`. */
function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t === etag || t === `W/${etag}`;
  });
}

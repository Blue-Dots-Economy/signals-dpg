import { asc, desc, inArray, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { item_actions, items } from '@dpg/database';
import z, {
  ActionFacetSelectionSchema,
  ActionSortKeySchema,
  FetchParticipantActionsQuerySchema,
  OwnedActionCountsSchema,
  OwnedItemActionSchema,
  ProblemOrLegacyResponse,
} from '@dpg/schemas';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { db } from '@api/db/postgres/drizzle_config';
import { rolloverCall } from '@/middleware/rollover_call';
import { participantScope } from '@/services/actions/action_scope';
import { buildActionView, type ActionViewRow } from '@/services/actions/action_view';
import { countScopedActionsForViews } from '@/services/actions/owned_action_counts';
import { buildScopedActionsWhere, scopedItemIds } from '@/services/actions/owned_actions';
import { isMinorProfile, minorItemIds } from '@/services/minor_profile';
import {
  holds_guardian_domain_profile,
  is_org_member,
  lookup_participant_age,
  resolve_service_participant,
} from './_resolve_service_participant.js';

type FetchActionsQuery = z.infer<typeof FetchParticipantActionsQuerySchema>;
type FetchActionsRequest = FastifyRequest<{ Querystring: FetchActionsQuery }>;

const FetchActionsResponseSchema = z.object({
  meta: z.object({
    total: z.number(),
    limit: z.number(),
    offset: z.number(),
    applied: z.object({
      sort: ActionSortKeySchema,
      statuses: z.string().array(),
      types: z.string().array(),
      facets: z.array(ActionFacetSelectionSchema).default([]),
      q: z.string().optional(),
    }),
    // `include=counts` only.
    counts: OwnedActionCountsSchema.optional(),
  }),
  actions: OwnedItemActionSchema.array(),
});

/**
 * GET /api/v1/action/fetch: one participant's requests, for a voice bot acting
 * for them with `acting_as_user_id`. Kept in its old shape until the rollover
 * ends (signals-dpg#1266); everyone else uses `GET /api/v1/actions`.
 */
export const fetch_actions: FastifyPluginAsyncZod = function (fastify) {
  fastify.route({
    url: '/fetch',
    config: { rbac: { access: 'service' }, voice_allowed: true },
    method: 'GET',
    preHandler: [auth_middleware_if_enabled, ...rolloverCall({ successor: '/api/v1/voice/caller' })],
    schema: {
      operationId: 'fetchActionsDeprecated',
      tags: ['action'],
      summary: "List a participant's requests (voice bots only)",
      deprecated: true,
      security: [{ apiKeyAuth: [] }],
      querystring: FetchParticipantActionsQuerySchema,
      response: {
        200: FetchActionsResponseSchema,
        400: ProblemOrLegacyResponse,
        401: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
      },
    },
    handler: fetch_actions_handler,
  });
  // Plugins return a promise; nothing here awaits (routes register synchronously).
  return Promise.resolve();
};

async function fetch_actions_handler(request: FetchActionsRequest, reply: FastifyReply) {
  if (!request.user?.id) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required to fetch actions',
    });
  }
  const { acting_as_user_id } = request.query;
  if (!acting_as_user_id) {
    return reply.code(400).send({
      error: 'ACTING_AS_REQUIRED',
      message: 'acting_as_user_id is required: name the participant whose actions to list',
    });
  }

  const participant = await resolve_service_participant({
    acting_org: request.acting_org,
    acting_as_user_id,
    lookup_participant: lookup_participant_age,
    is_org_member,
  });
  if (!participant.ok) {
    return reply.code(participant.status).send({ error: participant.error, message: participant.message });
  }
  if (participant.is_minor) {
    return reply.code(400).send({
      error: 'U18_NOT_ALLOWED',
      message: "an under-18 participant's actions cannot be read through this channel; use the app",
    });
  }
  if (participant.age_unknown && (await holds_guardian_domain_profile(participant.user_id))) {
    return reply.code(400).send({
      error: 'U18_NOT_ALLOWED',
      message: "this participant's age is not on file; record the age before reading their actions here",
    });
  }

  try {
    const itemIds = scopedItemIds(request.query);
    if (!(await ownsAll(participant.user_id, itemIds))) {
      return reply.code(403).send({
        error: 'FORBIDDEN_ITEM',
        message: 'item_id is not owned by the caller',
      });
    }
    return reply.code(200).send(await listActions(request, participant.user_id, itemIds));
  } catch (err) {
    // Not the query: `q` can be a person's name.
    request.log.error({ err }, 'Failed to fetch actions');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch actions',
    });
  }
}

/** Whether every named item is the participant's own, and none is a minor's profile they hold as guardian. */
async function ownsAll(userId: string, itemIds: string[]): Promise<boolean> {
  if (itemIds.length === 0) return true;
  const rows = await db
    .select({
      item_id: items.item_id,
      created_by: items.created_by,
      subject_birth_year: items.subject_birth_year,
    })
    .from(items)
    .where(inArray(items.item_id, itemIds));
  const owned = new Set(rows.filter((r) => r.created_by === userId && !isMinorProfile(r)).map((r) => r.item_id));
  return itemIds.every((id) => owned.has(id));
}

/** 'distance' is not a column: it is sorted in memory, on top of 'recent'. */
function orderFor(sort: FetchActionsQuery['sort']) {
  if (sort === 'oldest') return [asc(item_actions.updated_at), asc(item_actions.created_at)];
  if (sort === 'match_score') {
    return [sql`${item_actions.match_score} DESC NULLS LAST`, desc(item_actions.updated_at)];
  }
  return [desc(item_actions.updated_at), desc(item_actions.created_at)];
}

async function listActions(request: FetchActionsRequest, userId: string, itemIds: string[]) {
  const { log, query } = request;
  const { action_id, action_type, action_status, ownership_role, sort, q, limit, offset } = query;
  const facets = query.facets ?? [];
  const includes: readonly string[] = query.include ?? [];

  const scope = participantScope(userId);
  const where = buildScopedActionsWhere(scope, {
    action_id,
    action_type,
    action_status,
    item_ids: itemIds,
    ownership_role,
  });
  const select = () => db.select().from(item_actions).where(where).orderBy(...orderFor(sort));

  // Facets, `q` and distance are not SQL columns: those lists load every
  // matching row, then filter, sort and page in memory.
  const inMemory = facets.length > 0 || sort === 'distance' || q !== undefined;
  let total = 0;
  let rows: ActionViewRow[];
  if (inMemory) {
    rows = await select();
  } else {
    const [{ count }] = await db.select({ count: sql<number>`count(*)` }).from(item_actions).where(where);
    total = Number(count);
    rows = await select().limit(limit).offset(offset);
  }

  const view = await buildActionView(rows, {
    sidesOf: (row) => ({ source: row.source_item_owner === userId, target: row.target_item_owner === userId }),
    // As in the last release: a private name shows once the status reveals it
    // and that profile is live. A minor's never shows.
    revealPrivateNames: true,
    alwaysMaskedItemIds: await minorItemIds([...new Set(rows.flatMap((r) => [r.source_item_id, r.target_item_id]))]),
    facets,
    q,
    log,
  });

  let page = rows;
  if (inMemory) {
    if (q) await view.resolveRevealStatuses(rows);
    const passes = await Promise.all(rows.map(async (row) => (await view.passesFacets(row)) && view.passesSearch(row)));
    const matching = rows.filter((_, i) => passes[i]);
    if (sort === 'distance') {
      const distance = (row: ActionViewRow) => view.distanceFor(row) ?? Number.POSITIVE_INFINITY;
      // Equal distances (two missing ones included) keep the 'recent' order.
      matching.sort((a, b) => (distance(a) === distance(b) ? 0 : distance(a) - distance(b)));
    }
    total = matching.length;
    page = matching.slice(offset, offset + limit);
  }

  await view.resolveRevealStatuses(page);

  const withCounterparty = includes.includes('column_fields');
  const actions = await Promise.all(
    page.map(async (row) => ({
      ...row,
      created_at: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
      updated_at: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
      source_item_name: view.displayName(row.source_item_id, row.action_id, row.action_status),
      target_item_name: view.displayName(row.target_item_id, row.action_id, row.action_status),
      ownership_roles: view.ownershipRoles(row),
      distance_m: view.distanceFor(row),
      ...(withCounterparty ? { counterparty: await view.counterpartyFor(row) } : {}),
    })),
  );
  const counts = includes.includes('counts')
    ? await countScopedActionsForViews(scope, {
        action_type,
        item_ids: itemIds,
        getNetworkConfig: view.getNetworkConfig,
        onError: (err) => log.warn({ err }, 'saved-view count resolution failed for a group'),
      })
    : undefined;

  return {
    meta: {
      total,
      limit,
      offset,
      applied: {
        sort,
        statuses: action_status ?? [],
        types: action_type ?? [],
        facets,
        ...(q === undefined ? {} : { q }),
      },
      ...(counts ? { counts } : {}),
    },
    actions,
  };
}

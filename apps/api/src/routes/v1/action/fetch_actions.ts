import { asc, desc, inArray, sql } from 'drizzle-orm';
import { item_actions, items } from '@dpg/database';
import z, {
  ActionFacetSelectionSchema,
  ActionSortKeySchema,
  FetchOwnedActionsQuerySchema,
  OwnedActionCountsSchema,
  OwnedItemActionSchema,
} from '@dpg/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { db } from '@api/db/postgres/drizzle_config';
import type { FacetSelection } from '@/utils/facet_guard';
import { buildOwnedActionsWhere, scopedItemIds } from '@/services/actions/owned_actions';
import { countOwnedActionsForViews } from '@/services/actions/owned_action_counts';
import { buildActionView } from '@/services/actions/action_view';

type FetchOwnedActionsRequest = FastifyRequest<{
  Querystring: z.infer<typeof FetchOwnedActionsQuerySchema>;
}>;

const FetchOwnedActionsResponseSchema = z.object({
  meta: z.object({
    total: z.number(),
    limit: z.number(),
    offset: z.number(),
    // Echoes the filters/sort/facets applied to this page, so the UI can
    // render active-filter chips without re-deriving them.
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

export const fetch_actions: FastifyPluginAsyncZod = function (fastify) {
  fastify.route({
    url: '/fetch',
    config: { rbac: { access: 'signed_in' } },
    method: 'GET',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['action'],
      query: FetchOwnedActionsQuerySchema,
      response: {
        200: FetchOwnedActionsResponseSchema,
      },
    },
    handler: fetch_actions_handler,
  });
  // Plugins return a promise; nothing here awaits (routes register synchronously).
  return Promise.resolve();
};

const fetch_actions_handler = async (
  request: FetchOwnedActionsRequest,
  reply: FastifyReply
) => {
  const userId = request.user?.id;

  if (!userId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required to fetch actions',
    });
  }

  const {
    action_id,
    action_type,
    action_status,
    item_id,
    item_ids,
    ownership_role,
    q,
    sort,
    facets,
    include,
    limit,
    offset,
  } = request.query;
  const scopedIds = scopedItemIds({ item_id, item_ids });
  const includes: readonly string[] = include ?? [];

  // No partition pruning: an owner-scoped fetch across the caller's own
  // actions has no single network to prune on, so it relies on the
  // owner+status indexes.
  const whereClause = buildOwnedActionsWhere(userId, {
    action_id,
    action_type,
    action_status,
    item_ids: scopedIds,
    ownership_role,
  });

  // 'distance' has no SQL-orderable column: it is computed from item locations
  // in the enrichment stage, which re-sorts, so here it falls through to
  // 'recent'.
  const nonOldestOrderBy =
    sort === 'match_score'
      ? [sql`${item_actions.match_score} DESC NULLS LAST`, desc(item_actions.updated_at)]
      : [desc(item_actions.updated_at), desc(item_actions.created_at)]; // 'recent' default (and 'distance' fallthrough)
  const orderBy =
    sort === 'oldest'
      ? [asc(item_actions.updated_at), asc(item_actions.created_at)]
      : nonOldestOrderBy;

  try {
    // Ownership guard (defence in depth): the owner filter below already
    // yields an empty page for a foreign item_id, but a probe gets an explicit
    // 403 instead. Missing and foreign item_ids get the identical body, so
    // existence does not leak. Inside the try so a DB error gets the same
    // logged 500 as the queries below.
    if (scopedIds.length > 0) {
      const owned = await db
        .select({ item_id: items.item_id, created_by: items.created_by })
        .from(items)
        .where(inArray(items.item_id, scopedIds));
      const ownedIds = new Set(
        owned.filter((o) => o.created_by === userId).map((o) => o.item_id),
      );
      if (!scopedIds.every((id) => ownedIds.has(id))) {
        return reply.code(403).send({
          error: 'FORBIDDEN_ITEM',
          message: 'item_id is not owned by the caller',
        });
      }
    }

    // Two read paths over the same owner+status/type WHERE:
    // - Fast path (no facets, sort !== 'distance'): SQL LIMIT/OFFSET +
    //   count(*).
    // - Enriched path (facets or sort === 'distance'): neither is a SQL
    //   column on item_actions, so every matching row is loaded (bounded to
    //   one caller's actions), filtered/sorted in memory, and paged here.
    //   `total` is then the filtered count.
    const facetsList: Array<FacetSelection & { domain?: string }> = facets ?? [];
    const useEnrichedPath = facetsList.length > 0 || sort === 'distance' || Boolean(q);

    let matchingRows;
    let total: number;

    if (!useEnrichedPath) {
      const [{ count }] = await db
        .select({ count: sql<number>`count(*)` })
        .from(item_actions)
        .where(whereClause);
      matchingRows = await db
        .select()
        .from(item_actions)
        .where(whereClause)
        .orderBy(...orderBy)
        .limit(limit)
        .offset(offset);
      total = Number(count);
    } else {
      // No SQL LIMIT/OFFSET: paging happens after the in-memory filter/sort.
      matchingRows = await db
        .select()
        .from(item_actions)
        .where(whereClause)
        .orderBy(...orderBy);
      total = 0; // set below, once filtered.
    }

    // Names (a private one only at a revealing status on a live profile),
    // facet/geo metadata and the counterparty's column fields, for every
    // source + target item in matchingRows.
    const view = await buildActionView(matchingRows, {
      sidesOf: (row) => ({ source: row.source_item_owner === userId, target: row.target_item_owner === userId }),
      revealPrivateNames: true,
      facets: facetsList,
      q,
      log: request.log,
    });
    const { distanceFor, passesFacets, passesSearch, resolveRevealStatuses, displayName, counterpartyFor } = view;
    const getNetworkConfigCached = view.getNetworkConfig;

    let pageRows = matchingRows;
    const distanceByActionId = new Map<string, number | null>();

    if (useEnrichedPath) {
      if (q) await resolveRevealStatuses(matchingRows);
      const withComputed = await Promise.all(
        matchingRows.map(async (row) => ({
          row,
          distance_m: distanceFor(row),
          pass: await passesFacets(row),
        })),
      );
      let enriched = withComputed.filter((e) => e.pass && passesSearch(e.row));
      if (sort === 'distance') {
        // Stable sort: distance asc, nulls last, ties keep the SQL recency order.
        enriched = enriched
          .map((e, i) => ({ e, i }))
          .sort((a, b) => {
            if (a.e.distance_m == null && b.e.distance_m == null) return a.i - b.i;
            if (a.e.distance_m == null) return 1;
            if (b.e.distance_m == null) return -1;
            return a.e.distance_m - b.e.distance_m || a.i - b.i;
          })
          .map(({ e }) => e);
      }
      total = enriched.length;
      const page = enriched.slice(offset, offset + limit);
      pageRows = page.map((e) => e.row);
      for (const e of page) distanceByActionId.set(e.row.action_id, e.distance_m);
    } else {
      for (const row of matchingRows) {
        distanceByActionId.set(row.action_id, distanceFor(row));
      }
    }

    await resolveRevealStatuses(pageRows);

    const counterparties = includes.includes('column_fields')
      ? new Map(
          await Promise.all(pageRows.map(async (r) => [r.action_id, await counterpartyFor(r)] as const)),
        )
      : null;

    const counts = includes.includes('counts')
      ? await countOwnedActionsForViews(userId, {
          action_type,
          item_ids: scopedIds,
          getNetworkConfig: getNetworkConfigCached,
          onError: (err) =>
            request.log.warn({ err }, 'saved-view count resolution failed for a group'),
        })
      : undefined;

    return reply.code(200).send({
      meta: {
        total,
        limit,
        offset,
        applied: {
          sort,
          statuses: action_status ?? [],
          types: action_type ?? [],
          facets: facets ?? [],
          ...(q ? { q } : {}),
        },
        ...(counts ? { counts } : {}),
      },
      actions: pageRows.map((row) => ({
        ...row,
        created_at:
          row.created_at instanceof Date
            ? row.created_at
            : new Date(row.created_at),
        updated_at:
          row.updated_at instanceof Date
            ? row.updated_at
            : new Date(row.updated_at),
        source_item_name: displayName(
          row.source_item_id,
          row.action_id,
          row.action_status,
        ),
        target_item_name: displayName(
          row.target_item_id,
          row.action_id,
          row.action_status,
        ),
        ownership_roles: [
          ...(row.source_item_owner === userId ? (['initiated'] as const) : []),
          ...(row.target_item_owner === userId ? (['received'] as const) : []),
        ],
        // Computed from item locations; null when either side has none.
        distance_m: distanceByActionId.get(row.action_id) ?? null,
        ...(counterparties ? { counterparty: counterparties.get(row.action_id) ?? null } : {}),
      })),
    });
  } catch (err) {
    request.log.error({ err, query: request.query }, 'Failed to fetch actions');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch actions',
    });
  }
};


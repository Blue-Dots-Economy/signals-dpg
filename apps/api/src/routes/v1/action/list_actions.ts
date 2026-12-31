import { getTableColumns, inArray, sql, type SQL } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { item_actions, items } from '@dpg/database';
import { ActionListResponseSchema, ListActionsQuerySchema, PreconditionRequiredResponse, ProblemOrLegacyResponse, type ListActionsQuery } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { resolveCaller } from '@/services/authz/caller';
import { actionReadScope } from '@/services/actions/action_scope';
import { buildScopedActionsWhere, scopedItemIds, type ActionScope } from '@/services/actions/owned_actions';
import { countScopedActionsForViews } from '@/services/actions/owned_action_counts';
import { buildActionView, type ActionViewRow } from '@/services/actions/action_view';
import {
  actionCursorCondition,
  actionOrderBy,
  compareActionKeys,
  decodeActionCursor,
  encodeActionCursor,
  updatedAtKey,
  type ActionSortKey,
} from '@/services/actions/action_cursor';
import { accountsErrorHandler, PERMISSIONS_UNAVAILABLE, sendRefusal } from '../accounts/_account_access';
import { ITEM_NOT_FOUND } from '../item/_item_read';

type ListActionsRequest = FastifyRequest<{ Querystring: ListActionsQuery }>;

/** A row with its exact sort time and which sides the viewer holds. */
type ScopedRow = ActionViewRow & { updated_at_key: string; viewer_source: boolean; viewer_target: boolean };

const scopedColumns = (scope: ActionScope) => ({
  ...getTableColumns(item_actions),
  updated_at_key: updatedAtKey(),
  viewer_source: sql<boolean>`coalesce(${scope.source}, false)`,
  viewer_target: sql<boolean>`coalesce(${scope.target}, false)`,
});

/**
 * GET /api/v1/actions (X4, signals-dpg#1060): the actions on the caller's
 * profiles. An owner sees the actions on their own profiles; an org those on
 * the profiles in its custody, never through a minor's. The filters are those
 * of the former `GET /action/fetch`; paging is by an opaque cursor, not an offset.
 */
export const list_actions: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    schema: {
      operationId: 'listActions',
      tags: ['actions'],
      summary: "List the actions on the caller's profiles",
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      querystring: ListActionsQuerySchema,
      response: {
        200: ActionListResponseSchema,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemOrLegacyResponse,
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: listActionsHandler,
  });
};

async function listActionsHandler(request: ListActionsRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }
  const q = request.query;
  const cursor = q.cursor === undefined ? null : decodeActionCursor(q.cursor, q.sort);
  if (q.cursor !== undefined && cursor === null) {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'INVALID_CURSOR',
      message: 'cursor is not one this list issued for this sort.',
    });
  }

  const read = await actionReadScope(caller, request.log);
  if (read.kind === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);

  // Every named profile must be one the caller acts from; any other is absent, as on the item reads.
  const ids = scopedItemIds({ item_id: q.item_id, item_ids: q.item_ids });
  if (!(await holdsAll(read, ids))) return sendRefusal(request, reply, ITEM_NOT_FOUND);
  const includes: readonly string[] = q.include ?? [];
  if (read.kind === 'none') return reply.code(200).send({ data: [], ...(includes.includes('total') ? { total: 0 } : {}) });

  const where = buildScopedActionsWhere(read.scope, {
    action_id: q.action_id,
    action_type: q.action_type,
    action_status: q.action_status,
    item_ids: ids,
    ownership_role: q.ownership_role,
  });
  const facets = q.facets ?? [];
  // Facets, `q` and distance are not SQL columns: those lists load every
  // matching row (bounded to the caller's actions) and page in memory.
  const inMemory = facets.length > 0 || q.sort === 'distance' || Boolean(q.q);
  const columns = scopedColumns(read.scope);
  const loaded = inMemory
    ? { rows: await db.select(columns).from(item_actions).where(where).orderBy(...actionOrderBy(q.sort)), total: undefined }
    : await sqlPage(q, columns, where, cursor, includes.includes('total'));
  const rows = loaded.rows;

  const sides = new Map(rows.map((r) => [r.action_id, { source: r.viewer_source, target: r.viewer_target }]));
  const view = await buildActionView(rows, {
    sidesOf: (row) => sides.get(row.action_id) ?? { source: false, target: false },
    revealPrivateNames: caller.kind === 'owner',
    facets,
    q: q.q,
    log: request.log,
  });

  const keyOf = (row: ScopedRow): ActionSortKey => ({
    t: row.updated_at_key,
    i: row.action_id,
    k: row.match_score,
    d: view.distanceFor(row),
  });

  const paged = inMemory ? await memoryPage(rows, view, q, cursor, keyOf) : { page: rows, total: loaded.total };
  const hasMore = paged.page.length > q.limit;
  const page = paged.page.slice(0, q.limit);
  await view.resolveRevealStatuses(page);

  const { counterparties, counts } = await pageExtras(page, view, includes, {
    scope: read.scope,
    q,
    ids,
    log: request.log,
  });

  const last = page.at(-1);
  return reply.code(200).send({
    data: page.map((row) => listedAction(row, view, counterparties)),
    ...(hasMore && last ? { next_cursor: encodeActionCursor(q.sort, keyOf(last)) } : {}),
    ...(paged.total === undefined ? {} : { total: paged.total }),
    ...(counts ? { counts } : {}),
  });
}

type ReadScope = Awaited<ReturnType<typeof actionReadScope>>;
type ActionView = Awaited<ReturnType<typeof buildActionView>>;

/** Whether the caller acts from every named profile (true when none is named). */
async function holdsAll(read: ReadScope, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const named = await db
    .select({
      item_id: items.item_id,
      created_by: items.created_by,
      custodian_org_id: items.custodian_org_id,
      custodian_coordinator_id: items.custodian_coordinator_id,
      subject_birth_year: items.subject_birth_year,
    })
    .from(items)
    .where(inArray(items.item_id, ids));
  const held = new Set(named.filter((row) => read.kind === 'scope' && read.holds(row)).map((row) => row.item_id));
  return ids.every((id) => held.has(id));
}

/** One page (plus one row, to tell if there is more) read in SQL order. */
async function sqlPage(
  q: ListActionsQuery,
  columns: ReturnType<typeof scopedColumns>,
  where: SQL | undefined,
  cursor: ActionSortKey | null,
  withTotal: boolean,
): Promise<{ rows: ScopedRow[]; total: number | undefined }> {
  const conditions: SQL[] = [];
  if (where) conditions.push(where);
  if (cursor !== null && q.sort !== 'distance') conditions.push(actionCursorCondition(q.sort, cursor));
  const [page, count] = await Promise.all([
    db
      .select(columns)
      .from(item_actions)
      .where(sql.join(conditions.length > 0 ? conditions : [sql`true`], sql` and `))
      .orderBy(...actionOrderBy(q.sort))
      .limit(q.limit + 1),
    withTotal
      ? db.select({ n: sql<number>`count(*)` }).from(item_actions).where(where)
      : Promise.resolve(undefined),
  ]);
  return { rows: page, total: count === undefined ? undefined : Number(count[0]?.n ?? 0) };
}

/** Filters, sorts and pages the loaded rows in memory (facets, `q`, distance). */
async function memoryPage(
  rows: ScopedRow[],
  view: ActionView,
  q: ListActionsQuery,
  cursor: ActionSortKey | null,
  keyOf: (row: ScopedRow) => ActionSortKey,
): Promise<{ page: ScopedRow[]; total: number }> {
  if (q.q) await view.resolveRevealStatuses(rows);
  const passing: ScopedRow[] = [];
  for (const row of rows) {
    if ((await view.passesFacets(row)) && view.passesSearch(row)) passing.push(row);
  }
  const keyed = passing.map((row) => ({ row, key: keyOf(row) }));
  keyed.sort((a, b) => compareActionKeys(q.sort, a.key, b.key));
  const after = cursor === null ? keyed : keyed.filter((e) => compareActionKeys(q.sort, e.key, cursor) > 0);
  return { page: after.slice(0, q.limit + 1).map((e) => e.row), total: keyed.length };
}

/** The page's counterparties and saved-view counts, when asked for. */
async function pageExtras(
  page: ScopedRow[],
  view: ActionView,
  includes: readonly string[],
  ctx: { scope: ActionScope; q: ListActionsQuery; ids: string[]; log: FastifyBaseLogger },
) {
  const [counterparties, counts] = await Promise.all([
    includes.includes('column_fields') ? counterpartiesOf(page, view) : Promise.resolve(null),
    includes.includes('counts')
      ? countScopedActionsForViews(ctx.scope, {
          action_type: ctx.q.action_type,
          item_ids: ctx.ids,
          getNetworkConfig: view.getNetworkConfig,
          onError: (err) => ctx.log.warn({ err }, 'saved-view count resolution failed for a group'),
        })
      : Promise.resolve(undefined),
  ]);
  return { counterparties, counts };
}

async function counterpartiesOf(page: ScopedRow[], view: ActionView) {
  const entries = await Promise.all(page.map(async (row) => [row.action_id, await view.counterpartyFor(row)] as const));
  return new Map(entries);
}

/** One listed action, without the internal sort and side columns. */
function listedAction(
  row: ScopedRow,
  view: ActionView,
  counterparties: Awaited<ReturnType<typeof counterpartiesOf>> | null,
) {
  const { updated_at_key: _key, viewer_source: _source, viewer_target: _target, ...action } = row;
  return {
    ...action,
    source_item_name: view.displayName(row.source_item_id, row.action_id, row.action_status),
    target_item_name: view.displayName(row.target_item_id, row.action_id, row.action_status),
    ownership_roles: view.ownershipRoles(row),
    distance_m: view.distanceFor(row),
    ...(counterparties ? { counterparty: counterparties.get(row.action_id) ?? null } : {}),
  };
}

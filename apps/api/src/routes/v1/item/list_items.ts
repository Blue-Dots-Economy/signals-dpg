import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { SQL } from 'drizzle-orm';
import { ItemListResponse, ListItemsQuery, PreconditionRequiredResponse, ProblemOrLegacyResponse } from '@dpg/schemas';
import { resolveCaller, type Caller } from '@/services/authz/caller';
import { checkOrgReach, ORG_NOT_IN_TREE } from '@/services/authz/org_reach';
import { buildItemReads } from '@/services/items/read_items';
import {
  countItems,
  cursorCondition,
  custodianIn,
  encodeCursor,
  listConditions,
  matchingCustodians,
  readItemPage,
} from '@/services/items/item_list_query';
import {
  accountsErrorHandler,
  isNetworkWide,
  PERMISSIONS_UNAVAILABLE,
  sendRefusal,
} from '../accounts/_account_access';
import { auditAndCache, revealRefusal } from './_item_read';

type ListItemsRequest = FastifyRequest<{ Querystring: ListItemsQuery }>;

/**
 * GET /api/v1/items (I3, signals-dpg#1060): the owner's items, or the items an
 * org caller holds, by filter or by a list of ids. An id the caller cannot see
 * is absent from `data`, never an error. `reveal` needs an id or account filter:
 * a browse list never carries private fields.
 */
export const list_items: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    schema: {
      operationId: 'listItems',
      tags: ['items'],
      summary: 'List items by filter or by ids; private fields only on explicit reveal',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      querystring: ListItemsQuery,
      response: {
        200: ItemListResponse,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: listItemsHandler,
  });
};

const EMPTY = { data: [] };

interface ListView {
  ownerId: string | undefined;
  subjectIdentityId: string | undefined;
  /** The account whose named-contact profiles join the list (an adult owner session). */
  namedViewer: string | undefined;
}

/**
 * Whose items the list reads. An owner sees their own items and those they are
 * a named contact on (a child session only that child's), so an `account_id`
 * naming anyone else matches nothing (null).
 */
function viewOf(caller: Exclude<Caller, { kind: 'none' }>, accountId: string | undefined): ListView | null {
  if (caller.kind !== 'owner') return { ownerId: accountId, subjectIdentityId: undefined, namedViewer: undefined };
  if (accountId !== undefined && accountId !== caller.account_id) return null;
  const subjectIdentityId = caller.subject_identity_id;
  return {
    ownerId: caller.account_id,
    subjectIdentityId,
    namedViewer: subjectIdentityId === undefined ? caller.account_id : undefined,
  };
}

async function listItemsHandler(request: ListItemsRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }
  const q = request.query;
  const reveal = q.reveal ?? [];
  if (reveal.length > 0 && q.item_id === undefined && q.account_id === undefined) {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'REVEAL_NEEDS_IDS',
      message: 'reveal needs an item_id or account_id filter.',
    });
  }
  const refusal = await revealRefusal(request, caller, reveal);
  if (refusal) return sendRefusal(request, reply, refusal);

  const cursor = q.cursor === undefined ? null : cursorCondition(q.cursor, q.sort);
  if (q.cursor !== undefined && cursor === null) {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'INVALID_CURSOR',
      message: 'cursor is not one this list issued for this sort.',
    });
  }

  const view = viewOf(caller, q.account_id);
  if (view === null) return sendEmpty(reply);
  const { ownerId, subjectIdentityId, namedViewer } = view;
  const conditions = filterConditions(q, ownerId, caller.kind === 'org', subjectIdentityId, namedViewer !== undefined);
  if (conditions === null) return sendEmpty(reply);

  const scope = await custodyScope(caller, conditions, request);
  if (scope === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  if (scope === 'none') return sendEmpty(reply);
  if (scope !== 'all') conditions.push(scope);

  return sendPage(request, reply, conditions, cursor, namedViewer);
}

/** Reads one page under the conditions and sends it, with the reveal audit. */
async function sendPage(
  request: ListItemsRequest,
  reply: FastifyReply,
  conditions: SQL[],
  cursor: SQL | null,
  viewerAccountId: string | undefined,
) {
  const q = request.query;
  const reveal = q.reveal ?? [];
  const [page, total] = await Promise.all([
    readItemPage(cursor === null ? conditions : [...conditions, cursor], q.sort, q.limit),
    q.include?.includes('total') ? countItems(conditions) : Promise.resolve(undefined),
  ]);
  const rows = page.slice(0, q.limit);
  const last = rows.at(-1);
  const { data, revealed } = await buildItemReads(
    rows,
    { fields: q.fields, reveal, include: q.include ?? [], ...(viewerAccountId === undefined ? {} : { viewerAccountId }) },
    request.log,
  );
  if (!(await auditAndCache(request, reply, revealed))) return reply;
  const more = page.length > q.limit && last ? { next_cursor: encodeCursor(last, q.sort) } : {};
  return reply.code(200).send({ data, ...more, ...(total === undefined ? {} : { total }) });
}

/** The query's filters as SQL conditions; null when they can match nothing. */
function filterConditions(
  q: ListItemsQuery,
  ownerId: string | undefined,
  excludeMinors: boolean,
  subjectIdentityId: string | undefined,
  includeNamedContact: boolean,
): SQL[] | null {
  return listConditions({
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(q.item_id === undefined ? {} : { itemIds: q.item_id }),
    ...(q.item_network === undefined ? {} : { network: q.item_network }),
    ...(q.item_domain === undefined ? {} : { domain: q.item_domain }),
    ...(q.item_type === undefined ? {} : { itemType: q.item_type }),
    ...(q.lifecycle_status === undefined ? {} : { lifecycle: q.lifecycle_status }),
    excludeMinors,
    ...(subjectIdentityId === undefined ? {} : { subjectIdentityId }),
    includeNamedContact,
  });
}

const REACH_CONCURRENCY = 8;

/**
 * The custodians the caller reaches among the matching items, as SQL. An owner
 * and a network-wide service need none (`all`); an org reaches custodians
 * through the org tree, checked once per distinct custodian (at most
 * REACH_CONCURRENCY at a time) so paging stays exact. A custodian the tree
 * does not list is out of reach, as a deleted org is: one such item must not
 * turn every list into a 503. Only an outage of the tree is `unavailable`.
 */
async function custodyScope(
  caller: Caller,
  conditions: SQL[],
  request: FastifyRequest,
): Promise<SQL | 'all' | 'none' | 'unavailable'> {
  if (caller.kind === 'owner' || isNetworkWide(caller)) return 'all';
  const custodians = (await matchingCustodians(conditions)).filter((c): c is string => c !== null);
  const reached: string[] = [];
  for (let i = 0; i < custodians.length; i += REACH_CONCURRENCY) {
    const batch = custodians.slice(i, i + REACH_CONCURRENCY);
    const results = await Promise.all( // NOSONAR typescript:S9382 bounded batches of reach checks
      batch.map((c) => checkOrgReach({ callerOrgId: caller.org_id, custodianOrgId: c }, request.log)),
    );
    for (const [j, reach] of results.entries()) {
      if (reach.kind === 'reach') reached.push(batch[j] ?? '');
      else if (reach.kind === 'unavailable' && reach.reason !== ORG_NOT_IN_TREE) return 'unavailable';
    }
  }
  return custodianIn(reached.filter((c) => c !== '')) ?? 'none';
}

function sendEmpty(reply: FastifyReply) {
  reply.header('cache-control', 'private, no-cache');
  return reply.code(200).send(EMPTY);
}

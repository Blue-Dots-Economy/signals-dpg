import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
  compareCodeUnits,
  GetItemParams,
  GetItemQuery,
  ItemReadResponse,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
  ProblemResponse,
} from '@dpg/schemas';
import { assertCustody, resolveCaller } from '@/services/authz/caller';
import { isMinorProfile } from '@/services/minor_profile';
import { buildItemReads } from '@/services/items/read_items';
import { readItemById } from '@/services/items/item_list_query';
import { accountsErrorHandler, PERMISSIONS_UNAVAILABLE, sendRefusal } from '../accounts/_account_access';
import { auditAndCache, ITEM_NOT_FOUND, revealRefusal } from './_item_read';

type GetItemRequest = FastifyRequest<{ Params: GetItemParams; Querystring: GetItemQuery }>;

/**
 * GET /api/v1/items/{item_id} (I2, signals-dpg#1060): one item. The owner reads
 * their own; an org caller reads an item in its custody. Anything else is 404,
 * so the item's existence is not disclosed. Private fields only with `reveal`.
 */
export const get_item: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'GET',
    url: '/:item_id',
    config: { rbac: { owner: true, capability: 'profiles.view' }, subject_scope_allowed: true },
    schema: {
      operationId: 'getItem',
      tags: ['items'],
      summary: 'Read one item; private fields only on explicit reveal',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      params: GetItemParams,
      querystring: GetItemQuery,
      response: {
        200: ItemReadResponse,
        304: z.null().describe('Not modified: the If-None-Match ETag is current.'),
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: getItemHandler,
  });
};

async function getItemHandler(request: GetItemRequest, reply: FastifyReply) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }
  const reveal = request.query.reveal ?? [];
  const refusal = await revealRefusal(request, caller, reveal);
  if (refusal) return sendRefusal(request, reply, refusal);

  const row = await readItemById(request.params.item_id);
  if (!row) return sendRefusal(request, reply, ITEM_NOT_FOUND);
  const custody = await assertCustody(caller, row, request.log);
  if (custody === 'unavailable') return sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
  // Org callers never read a minor's profile, as on every other org read.
  if (custody === 'not_found' || (caller.kind === 'org' && isMinorProfile(row))) {
    return sendRefusal(request, reply, ITEM_NOT_FOUND);
  }

  const include = request.query.include ?? [];
  // Verification and consent live in other tables and change without a
  // version bump, so a body carrying them is never confirmed by an ETag.
  const etag = include.length > 0 ? null : representationEtag(row.version, request.query.fields, reveal);
  if (etag !== null) {
    reply.header('etag', etag);
    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
      reply.header('cache-control', 'private, no-cache');
      return reply.code(304).send();
    }
  }

  const { data, revealed } = await buildItemReads(
    [row],
    {
      fields: request.query.fields,
      reveal,
      include,
      ...(caller.kind === 'owner' && caller.subject_identity_id === undefined ? { viewerAccountId: caller.account_id } : {}),
    },
    request.log,
  );
  if (!(await auditAndCache(request, reply, revealed))) return reply;
  return reply.code(200).send(data[0]);
}

/**
 * The ETag of one representation: the item version plus a short hash of the
 * normalised `fields` and `reveal`, so a masked or projected body never
 * confirms a revealed or full one.
 */
function representationEtag(version: number, fields: string[] | undefined, reveal: readonly string[]): string {
  const norm = (v: readonly string[] | undefined) => (v === undefined ? '' : [...new Set(v)].sort(compareCodeUnits).join(','));
  const hash = createHash('sha256').update(`fields=${norm(fields)};reveal=${norm(reveal)}`).digest('hex').slice(0, 8);
  return `"${version}-${hash}"`;
}

/** Weak comparison (RFC 9110 13.1.2): any listed tag, `W/` or not, or `*`. */
function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header.split(',').some((tag) => {
    const t = tag.trim();
    return t === '*' || t === etag || t === `W/${etag}`;
  });
}

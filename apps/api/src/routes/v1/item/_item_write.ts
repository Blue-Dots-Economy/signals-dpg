import type { FastifyReply, FastifyRequest } from 'fastify';
import z, { type ProblemError } from '@dpg/schemas';
import { assertCustody, resolveCaller, type Caller } from '@/services/authz/caller';
import { readItemById, type ItemReadRow } from '@/services/items/item_list_query';
import { serialiseItem } from '@/services/items/read_items';
import { isMinorProfile } from '@/services/minor_profile';
import { etagFor, PERMISSIONS_UNAVAILABLE, sendRefusal, type Refusal } from '../accounts/_account_access';
import { ITEM_NOT_FOUND } from './_item_read';

/** Shared by the item write routes (I4, I5, I6): caller, custody, If-Match and error shapes. */

export const MERGE_PATCH = 'application/merge-patch+json';

/** Route `headers` schema: documents `If-Match` and keeps every other header. */
export const IfMatchHeaders = z.looseObject({
  'if-match': z
    .string()
    .optional()
    .meta({ description: 'The ETag from the last read of this item. Required.' }),
});

const IF_MATCH_REQUIRED: Refusal = {
  status: 428,
  error: 'IF_MATCH_REQUIRED',
  message: 'Send If-Match with the ETag from the last read of this item.',
};

export const VERSION_MISMATCH: Refusal = {
  status: 412,
  error: 'VERSION_MISMATCH',
  message: 'This profile changed since it was read. Reload it and try again.',
};

/**
 * `If-Match`, compared strongly (RFC 9110 §13.1.1). Any ETag this resource
 * sends names a row version: `"<version>"` from a write, `"<version>-<hash>"`
 * from a read. `*` matches any existing item. A weak, malformed or listed tag
 * matches nothing.
 */
export type ItemIfMatch = { kind: 'missing' } | { kind: 'any' } | { kind: 'version'; version: number | null };

export function parseItemIfMatch(header: string | string[] | undefined): ItemIfMatch {
  if (header === undefined || (typeof header === 'string' && header.trim() === '')) return { kind: 'missing' };
  if (Array.isArray(header)) return { kind: 'version', version: null };
  const value = header.trim();
  if (value === '*') return { kind: 'any' };
  const match = /^"(\d{1,9})(?:-[0-9a-f]{8})?"$/.exec(value);
  return { kind: 'version', version: match ? Number(match[1]) : null };
}

/**
 * The version an If-Match write must land on, `undefined` for `*`, or the
 * refusal (428 missing, 412 for a tag that cannot match `currentVersion`).
 */
export function expectedVersionFor(
  request: FastifyRequest,
  currentVersion: number,
): { ok: true; version: number | undefined } | { ok: false; refusal: Refusal } {
  const ifMatch = parseItemIfMatch(request.headers['if-match']);
  if (ifMatch.kind === 'missing') return { ok: false, refusal: IF_MATCH_REQUIRED };
  if (ifMatch.kind === 'any') return { ok: true, version: undefined };
  if (ifMatch.version !== currentVersion) return { ok: false, refusal: VERSION_MISMATCH };
  return { ok: true, version: ifMatch.version };
}

export type WritableItem = { caller: Caller; row: ItemReadRow };

/**
 * Resolves the caller and the item they may write, or sends the refusal and
 * returns null. The owner reaches their own items (an `admin` user role any
 * item, until #1021 removes it, where `adminBypass` is set). An org reaches the
 * items in its custody, never a minor's profile, as on the reads; only a
 * `network_service` org on its own service token passes for a minor where
 * `networkServiceMinors` is set (today's lifecycle bypass). A miss is 404, so
 * the item's existence is not disclosed.
 */
export async function writableItem(
  request: FastifyRequest,
  reply: FastifyReply,
  itemId: string,
  options: { adminBypass?: boolean; networkServiceMinors?: boolean } = {},
): Promise<WritableItem | null> {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    await sendRefusal(request, reply, {
      status: 400,
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
    return null;
  }
  const row = await readItemById(itemId);
  if (!row) {
    await sendRefusal(request, reply, ITEM_NOT_FOUND);
    return null;
  }
  if (caller.kind === 'owner' && options.adminBypass && request.user?.role === 'admin') return { caller, row };

  const custody = await assertCustody(caller, row, request.log);
  if (custody === 'unavailable') {
    await sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
    return null;
  }
  const networkService = caller.kind === 'org' && caller.org_type === 'network_service' && caller.via === 'service';
  const minorRefused = caller.kind === 'org' && isMinorProfile(row) && !(options.networkServiceMinors && networkService);
  if (custody === 'not_found' || minorRefused) {
    await sendRefusal(request, reply, ITEM_NOT_FOUND);
    return null;
  }
  return { caller, row };
}

/**
 * 200 with the item as it now stands and its strong ETag, read after the
 * write committed. 404 if it went in between (a delete).
 */
export async function sendWrittenItem(request: FastifyRequest, reply: FastifyReply, itemId: string) {
  const row = await readItemById(itemId);
  if (!row) return sendRefusal(request, reply, ITEM_NOT_FOUND);
  return reply.code(200).header('etag', etagFor(row.version)).send(serialiseItem(row));
}

/**
 * The status and per-input detail this resource answers a write failure with.
 * Input that cannot be stored is 422 here (the older routes answer 400 or 409
 * for the same codes).
 */
export function toResourceError(
  status: number,
  body: Record<string, unknown>,
): { status: number; errors: ProblemError[] } {
  const code = typeof body.error === 'string' ? body.error : '';
  if (code === 'PROFILE_EXISTS' && typeof body.item_id === 'string') {
    return { status: 409, errors: [{ code: 'profile_exists', item_id: body.item_id }] };
  }
  if (code === 'INVALID_ITEM_STATE') {
    const fields = z.record(z.string(), z.string()).safeParse(body.fields);
    const errors: ProblemError[] = fields.success
      ? Object.entries(fields.data).map(([field, detail]): ProblemError => ({
          code: 'invalid',
          pointer: `/item_state/${field}`,
          detail,
        }))
      : [];
    return { status: 422, errors };
  }
  if (code === 'PROFILE_LIMIT_REACHED') return { status: 422, errors: [] };
  return { status, errors: [] };
}

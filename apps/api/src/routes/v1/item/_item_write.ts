import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import z, { type CreatedItemResponse, type ProblemError, type WrittenItemResponse } from '@dpg/schemas';
import { assertCustody, resolveCaller, type Caller, type CustodyCheck } from '@/services/authz/caller';
import { checkOrgReach } from '@/services/authz/org_reach';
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
    .meta({ description: 'One strong ETag from the last read of this item, or `*`. Required. A list of ETags is answered 412.' }),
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
 * items in its custody, never a minor's profile, as on the reads. A
 * `network_service` org on its own service token reaches every item, minors
 * included, only where `networkServiceBypass` is set (today's lifecycle
 * bypass); elsewhere it is held to custody or the items its service account
 * created. A miss is
 * 404, so the item's existence is not disclosed.
 */
export async function writableItem(
  request: FastifyRequest,
  reply: FastifyReply,
  itemId: string,
  options: { adminBypass?: boolean; networkServiceBypass?: boolean } = {},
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
  const adminOwner = caller.kind === 'owner' && caller.subject_identity_id === undefined && request.user?.role === 'admin';
  if (adminOwner && options.adminBypass) return { caller, row };

  const networkService = caller.kind === 'org' && caller.org_type === 'network_service' && caller.via === 'service';
  const custody =
    networkService && !options.networkServiceBypass
      ? await serviceAccountCustody(caller, row, request.user?.id, request.log)
      : await assertCustody(caller, row, request.log);
  if (custody === 'unavailable') {
    await sendRefusal(request, reply, PERMISSIONS_UNAVAILABLE);
    return null;
  }
  const minorRefused = caller.kind === 'org' && isMinorProfile(row) && !(options.networkServiceBypass && networkService);
  if (custody === 'not_found' || minorRefused) {
    await sendRefusal(request, reply, ITEM_NOT_FOUND);
    return null;
  }
  return { caller, row };
}

/** A network_service org's custody without its network-wide scope. */
async function serviceAccountCustody(
  caller: Caller,
  row: ItemReadRow,
  serviceAccountId: string | undefined,
  log: FastifyBaseLogger,
): Promise<CustodyCheck> {
  if (caller.kind !== 'org') return 'not_found';
  if (serviceAccountId !== undefined && row.created_by === serviceAccountId) return 'ok';
  if (row.custodian_org_id === null) return 'not_found';
  const reach = await checkOrgReach({ callerOrgId: caller.org_id, custodianOrgId: row.custodian_org_id }, log);
  if (reach.kind === 'reach') return 'ok';
  return reach.kind === 'no_reach' ? 'not_found' : 'unavailable';
}

/**
 * 200 with the item as it now stands and its strong ETag, read after the
 * write committed. 404 if it went in between (a delete).
 */
/** The written item; `contactsToCheck` are the named-contact roles the write gave no access. */
export async function sendWrittenItem(
  request: FastifyRequest,
  reply: FastifyReply,
  itemId: string,
  contactsToCheck: readonly string[] = [],
) {
  const row = await readItemById(itemId);
  if (!row) return sendRefusal(request, reply, ITEM_NOT_FOUND);
  return reply.code(200).header('etag', etagFor(row.version)).send(withContactsToCheck(serialiseItem(row), contactsToCheck));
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

/** Adds the named-contact roles the owner should check to a create or edit answer. */
export function withContactsToCheck(item: CreatedItemResponse, roles: readonly string[]): WrittenItemResponse {
  return roles.length === 0 ? item : { ...item, contacts_to_check: [...roles] };
}

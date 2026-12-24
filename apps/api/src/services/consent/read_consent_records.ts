/**
 * Reads of the consent ledger for `GET /consent-records` (C2/C3): who may see
 * which rows, the `latest` filter and keyset paging.
 *
 * @module apps/api/services/consent/read_consent_records
 */
import { and, desc, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { ConsentRecord, ConsentRecordCategory, ListConsentRecordsQuery } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import type { Caller } from '@/services/authz/caller';
import { findAccountById } from '@/services/accounts/account_store';
import { readHeldItems } from '@/services/accounts/account_summary';
import { accountAccess } from '@/routes/v1/accounts/_account_access';
import { ledgerCategory } from './serialise_consent_record';
import { latestIdsOf, serialiseRows } from './latest_consent';

export type ReadRefusal = { ok: false; status: number; error: string; message: string };

const refuse = (status: number, error: string, message: string): ReadRefusal => ({ ok: false, status, error, message });
const ACCOUNT_NOT_FOUND = refuse(404, 'ACCOUNT_NOT_FOUND', 'No account with this id is within reach.');
const ITEM_NOT_FOUND = refuse(404, 'ITEM_NOT_FOUND', 'No profile with this id is within reach.');
const UNAVAILABLE = refuse(503, 'PERMISSIONS_UNAVAILABLE', 'Permissions could not be checked; try again shortly.');

/**
 * What the caller may see of one account's rows: the account itself, and
 * `itemIds` null for every item (the owner) or the profiles within reach.
 * A child session sees its own profiles and the account's terms and privacy.
 */
export interface ConsentView {
  accountId: string;
  itemIds: string[] | null;
  accountCategories: readonly string[] | null;
}

export async function resolveView(
  caller: Caller,
  accountId: string | undefined,
  log: FastifyBaseLogger,
): Promise<ConsentView | ReadRefusal> {
  if (caller.kind === 'owner') {
    if (accountId !== undefined && accountId !== caller.account_id) return ACCOUNT_NOT_FOUND;
    if (caller.subject_identity_id === undefined) {
      return { accountId: caller.account_id, itemIds: null, accountCategories: null };
    }
    const held = await readHeldItems(caller.account_id, {
      includeMinorProfiles: true,
      subjectIdentityId: caller.subject_identity_id,
    });
    if (held === 'unavailable') return UNAVAILABLE;
    return { accountId: caller.account_id, itemIds: held.map((h) => h.item_id), accountCategories: ['terms', 'privacy'] };
  }
  if (accountId === undefined) return refuse(400, 'VALIDATION_FAILED', 'account_id is required for an org caller.');
  const account = await findAccountById(accountId);
  if (!account) return ACCOUNT_NOT_FOUND;
  const access = accountAccess(caller, log);
  const visible = await access.canSee(account);
  if (visible === 'unavailable') return UNAVAILABLE;
  if (!visible) return ACCOUNT_NOT_FOUND;
  const held = await readHeldItems(account.id, access.scope);
  if (held === 'unavailable') return UNAVAILABLE;
  return { accountId: account.id, itemIds: held.map((h) => h.item_id), accountCategories: null };
}

function viewConditions(view: ConsentView): SQL[] {
  const accountRows = view.accountCategories === null
    ? isNull(consent_record.itemId)
    : and(isNull(consent_record.itemId), inArray(consent_record.consentCategory, [...view.accountCategories]));
  const conds: SQL[] = [eq(consent_record.userId, view.accountId)];
  if (view.itemIds !== null) {
    const itemRows = view.itemIds.length > 0 ? inArray(consent_record.itemId, view.itemIds) : undefined;
    const visible = itemRows ? or(accountRows, itemRows) : accountRows;
    if (visible) conds.push(visible);
  }
  return conds;
}

const encodeCursor = (seq: number) => Buffer.from(JSON.stringify({ seq }), 'utf8').toString('base64url');

function decodeCursor(cursor: string): number | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && 'seq' in parsed && Number.isSafeInteger(parsed.seq)) {
      return Number(parsed.seq);
    }
  } catch {
    // Not one of ours: answered as a bad cursor below.
  }
  return null;
}

export interface ConsentPage {
  ok: true;
  data: ConsentRecord[];
  next_cursor?: string;
}

/** C2: one page of the rows the caller may see, newest first. */
export async function listConsentRecords(
  caller: Caller,
  query: ListConsentRecordsQuery,
  log: FastifyBaseLogger,
): Promise<ConsentPage | ReadRefusal> {
  const view = await resolveView(caller, query.account_id, log);
  if ('ok' in view) return view;
  if (query.item_id !== undefined && view.itemIds !== null && !view.itemIds.includes(query.item_id)) return ITEM_NOT_FOUND;

  const conds = viewConditions(view);
  if (query.item_id !== undefined) conds.push(eq(consent_record.itemId, query.item_id));
  if (query.action_id !== undefined) conds.push(eq(consent_record.actionId, query.action_id));
  if (query.network !== undefined) conds.push(eq(consent_record.network, query.network));
  if (query.given_by !== undefined) conds.push(eq(consent_record.givenBy, query.given_by));
  if (query.category !== undefined) {
    conds.push(inArray(consent_record.consentCategory, query.category.map((c: ConsentRecordCategory) => ledgerCategory(c))));
  }
  const latestIds = latestIdsOf(view.accountId);
  if (query.latest === true) conds.push(sql`${consent_record.id} IN (${latestIds})`);
  if (query.cursor !== undefined) {
    const seq = decodeCursor(query.cursor);
    if (seq === null) return refuse(400, 'INVALID_CURSOR', 'cursor is not one this list issued.');
    conds.push(lt(consent_record.seq, seq));
  }

  const rows = await db
    .select({ row: consent_record, latest: sql<boolean>`${consent_record.id} IN (${latestIds})` })
    .from(consent_record)
    .where(and(...conds))
    .orderBy(desc(consent_record.seq))
    .limit(query.limit + 1);
  const page = rows.slice(0, query.limit);
  const latest = new Set(page.filter((r) => r.latest).map((r) => r.row.id));
  const data = await serialiseRows(page.map((r) => r.row), latest);
  const last = page.at(-1);
  return { ok: true, data, ...(rows.length > query.limit && last ? { next_cursor: encodeCursor(last.row.seq) } : {}) };
}

/** C3: one row, when the caller may see it. */
export async function getConsentRecord(
  caller: Caller,
  id: string,
  log: FastifyBaseLogger,
): Promise<{ ok: true; record: ConsentRecord } | ReadRefusal> {
  const notFound = refuse(404, 'CONSENT_RECORD_NOT_FOUND', 'No consent record with this id is within reach.');
  const [found] = await db.select().from(consent_record).where(eq(consent_record.id, id)).limit(1);
  if (!found) return notFound;
  const view = await resolveView(caller, found.userId, log);
  if ('ok' in view) return view.status === 503 ? view : notFound;
  const [row] = await db
    .select({ row: consent_record, latest: sql<boolean>`${consent_record.id} IN (${latestIdsOf(view.accountId)})` })
    .from(consent_record)
    .where(and(eq(consent_record.id, id), ...viewConditions(view)))
    .limit(1);
  if (!row) return notFound;
  const [record] = await serialiseRows([row.row], row.latest ? new Set([row.row.id]) : new Set());
  return record ? { ok: true, record } : notFound;
}

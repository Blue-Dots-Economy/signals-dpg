import { and, asc, desc, eq, getTableColumns, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import z from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { items } from '@dpg/database';
import { notMinorProfile } from '@/services/minor_profile';
import { namedContactItemCondition } from '@/services/authz/named_contact';
import { subjectScopeCondition } from '@/services/authz/subject_scope';
import { isAccountId } from '@/utils/account_id';

/**
 * The SQL of the item list (signals-dpg#1060, I3): filters, the keyset cursor
 * and the custodian scope. Item ids are uuids, so `isAccountId` doubles as the
 * id-shape check: a malformed id names no row.
 */

// Built per query, not at import: the column helpers stay out of module load.
const readColumns = () => ({
  ...getTableColumns(items),
  // The exact stored value for the keyset cursor, as UTC ISO with microseconds; a JS Date drops them.
  created_at_key: sql<string>`to_char(${items.created_at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
});

export type ItemReadRow = typeof items.$inferSelect & { created_at_key: string };

/** The item with this id, or null (a non-uuid id names no item). */
export async function readItemById(itemId: string): Promise<ItemReadRow | null> {
  if (!isAccountId(itemId)) return null;
  const [row] = await db.select(readColumns()).from(items).where(eq(items.item_id, itemId)).limit(1);
  return row ?? null;
}

export interface ItemListFilter {
  ownerId?: string;
  itemIds?: string[];
  network?: string;
  domain?: string;
  itemType?: string;
  lifecycle?: Array<'draft' | 'live' | 'paused' | 'retired'>;
  /** Leave minors' profiles out (org callers, as on every other org read). */
  excludeMinors: boolean;
  /** A child session: only the profiles whose `subject` row names this identity row. */
  subjectIdentityId?: string;
  /** With `ownerId`: also the profiles that account is a named contact on (signals-dpg#1208). */
  includeNamedContact?: boolean;
}

/** The lifecycle filter: the listed statuses, or everything but retired. */
function lifecycleCondition(lifecycle: ItemListFilter['lifecycle']): SQL {
  return lifecycle !== undefined && lifecycle.length > 0
    ? inArray(items.lifecycle_status, lifecycle)
    : ne(items.lifecycle_status, 'retired');
}

/** The filter as SQL, without the custody scope and the cursor. */
export function listConditions(f: ItemListFilter): SQL[] | null {
  const conditions: SQL[] = [];
  if (f.ownerId !== undefined) {
    if (!isAccountId(f.ownerId)) return null;
    const owned = eq(items.created_by, f.ownerId);
    conditions.push(f.includeNamedContact ? (or(owned, namedContactItemCondition(f.ownerId)) ?? owned) : owned);
  }
  if (f.itemIds !== undefined) {
    const ids = f.itemIds.filter((id) => isAccountId(id));
    if (ids.length === 0) return null;
    conditions.push(inArray(items.item_id, ids));
  }
  if (f.network !== undefined) conditions.push(eq(items.item_network, f.network));
  if (f.domain !== undefined) conditions.push(eq(items.item_domain, f.domain));
  if (f.itemType !== undefined) conditions.push(eq(items.item_type, f.itemType));
  conditions.push(lifecycleCondition(f.lifecycle));
  const notMinor = f.excludeMinors ? notMinorProfile() : null;
  if (notMinor) conditions.push(notMinor);
  if (f.subjectIdentityId !== undefined) conditions.push(subjectScopeCondition(f.subjectIdentityId));
  return conditions;
}

/** The distinct custodians of the matching items, to resolve reach once per org. */
export async function matchingCustodians(conditions: SQL[]): Promise<Array<string | null>> {
  const rows = await db
    .selectDistinct({ custodian: items.custodian_org_id })
    .from(items)
    .where(and(...conditions));
  return rows.map((r) => r.custodian);
}

/** Custody scope as SQL: the custodians the caller reaches. */
export function custodianIn(custodians: Array<string | null>): SQL | null {
  const named = custodians.filter((c): c is string => c !== null);
  return named.length === 0 ? null : inArray(items.custodian_org_id, named);
}

export type ListSort = 'created_at' | '-created_at';

// Exactly the form `created_at_key` produces; anything else is not a cursor this route issued.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const Cursor = z
  .object({ t: z.string().regex(CURSOR_TIME), i: z.uuid(), s: z.enum(['created_at', '-created_at']) })
  .strict();
type Cursor = z.infer<typeof Cursor>;

export function encodeCursor(row: ItemReadRow, sort: ListSort): string {
  const c: Cursor = { t: row.created_at_key, i: row.item_id, s: sort };
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

/** Whether a cursor time names a real instant: it survives a round trip at millisecond precision. */
function isRealInstant(t: string): boolean {
  const d = new Date(t);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 23) === t.slice(0, 23);
}

/** The cursor's keyset condition, or null when the cursor is not one this route issued for `sort`. */
export function cursorCondition(cursor: string, sort: ListSort): SQL | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const c = Cursor.safeParse(parsed);
  if (!c.success || c.data.s !== sort || !isRealInstant(c.data.t)) return null;
  return sort === '-created_at'
    ? sql`(${items.created_at}, ${items.item_id}) < (${c.data.t}::timestamptz, ${c.data.i}::uuid)`
    : sql`(${items.created_at}, ${items.item_id}) > (${c.data.t}::timestamptz, ${c.data.i}::uuid)`;
}

/** One page (`limit` + 1 rows, so the caller can tell whether there is a next page). */
export function readItemPage(conditions: SQL[], sort: ListSort, limit: number): Promise<ItemReadRow[]> {
  const order = sort === '-created_at' ? [desc(items.created_at), desc(items.item_id)] : [asc(items.created_at), asc(items.item_id)];
  return db
    .select(readColumns())
    .from(items)
    .where(and(...conditions))
    .orderBy(...order)
    .limit(limit + 1);
}

export async function countItems(conditions: SQL[]): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(items).where(and(...conditions));
  return row?.n ?? 0;
}


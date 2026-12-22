import { and, asc, desc, eq, getTableColumns, inArray, ne, sql, type SQL } from 'drizzle-orm';
import z from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { items } from '@dpg/database';
import { notMinorProfile } from '@/services/minor_profile';
import { isAccountId } from '@/utils/account_id';

/**
 * The SQL of the item list (signals-dpg#1060, I3): filters, the keyset cursor
 * and the custodian scope. Item ids are uuids, so `isAccountId` doubles as the
 * id-shape check: a malformed id names no row.
 */

// Built per query, not at import: the column helpers stay out of module load.
const readColumns = () => ({
  ...getTableColumns(items),
  // The exact stored value for the keyset cursor; a JS Date drops microseconds.
  created_at_key: sql<string>`${items.created_at}::text`,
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
}

/** The filter as SQL, without the custody scope and the cursor. */
export function listConditions(f: ItemListFilter): SQL[] | null {
  const conditions: SQL[] = [];
  if (f.ownerId !== undefined) {
    if (!isAccountId(f.ownerId)) return null;
    conditions.push(eq(items.created_by, f.ownerId));
  }
  if (f.itemIds !== undefined) {
    const ids = f.itemIds.filter((id) => isAccountId(id));
    if (ids.length === 0) return null;
    conditions.push(inArray(items.item_id, ids));
  }
  if (f.network !== undefined) conditions.push(eq(items.item_network, f.network));
  if (f.domain !== undefined) conditions.push(eq(items.item_domain, f.domain));
  if (f.itemType !== undefined) conditions.push(eq(items.item_type, f.itemType));
  if (f.lifecycle !== undefined && f.lifecycle.length > 0) {
    conditions.push(inArray(items.lifecycle_status, f.lifecycle));
  } else {
    conditions.push(ne(items.lifecycle_status, 'retired'));
  }
  if (f.excludeMinors) {
    const notMinor = notMinorProfile();
    if (notMinor) conditions.push(notMinor);
  }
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

const Cursor = z.object({ t: z.string().min(1), i: z.uuid(), s: z.enum(['created_at', '-created_at']) });
type Cursor = z.infer<typeof Cursor>;

export function encodeCursor(row: ItemReadRow, sort: ListSort): string {
  const c: Cursor = { t: row.created_at_key, i: row.item_id, s: sort };
  return Buffer.from(JSON.stringify(c)).toString('base64url');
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
  if (!c.success || c.data.s !== sort || Number.isNaN(Date.parse(c.data.t))) return null;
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


import { asc, desc, sql, type SQL } from 'drizzle-orm';
import { item_actions } from '@dpg/database';
import z from '@dpg/schemas';

/**
 * Keyset paging for `GET /actions` (signals-dpg#1060, X4). Every sort ends on
 * `updated_at` and then `action_id`, so rows with tied keys still page in one
 * fixed order: no row is skipped or repeated across pages.
 *
 * - `recent`: updated_at desc, action_id desc
 * - `oldest`: updated_at asc, action_id asc
 * - `match_score`: score desc with no score last, then as `recent`
 * - `distance`: metres asc with no distance last, then as `recent`. Distance
 *   is not a column, so this sort and its cursor run in memory.
 *   Distances are computed live from the items' locations, so a row can
 *   repeat or be skipped if a counterparty moves between pages.
 */
export type ActionListSort = 'recent' | 'oldest' | 'match_score' | 'distance';

/** A row's position in a sort. `t` is `updated_at` exactly as stored (microseconds). */
export interface ActionSortKey {
  t: string;
  i: string;
  k?: number | null;
  d?: number | null;
}

// Exactly the form `updated_at_key` produces; anything else is not a cursor this route issued.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const base = { t: z.string().regex(CURSOR_TIME), i: z.uuid() };
const Cursor = z.discriminatedUnion('s', [
  z.object({ s: z.literal('recent'), ...base }).strict(),
  z.object({ s: z.literal('oldest'), ...base }).strict(),
  z.object({ s: z.literal('match_score'), ...base, k: z.number().nullable() }).strict(),
  z.object({ s: z.literal('distance'), ...base, d: z.number().min(0).nullable() }).strict(),
]);
type Cursor = z.infer<typeof Cursor>;

/** `updated_at` as UTC ISO with microseconds; a JS Date drops them. */
export const updatedAtKey = () =>
  sql<string>`to_char(${item_actions.updated_at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const scoreKey = () => sql`coalesce(${item_actions.match_score}, '-infinity'::real)`;

export function encodeActionCursor(sort: ActionListSort, key: ActionSortKey): string {
  let c: Cursor;
  if (sort === 'match_score') c = { s: sort, t: key.t, i: key.i, k: key.k ?? null };
  else if (sort === 'distance') c = { s: sort, t: key.t, i: key.i, d: key.d ?? null };
  else c = { s: sort, t: key.t, i: key.i };
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

/** Whether a cursor time names a real instant: it survives a round trip at millisecond precision. */
function isRealInstant(t: string): boolean {
  const d = new Date(t);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 23) === t.slice(0, 23);
}

/** The cursor's sort key, or null when the cursor is not one this route issued for `sort`. */
export function decodeActionCursor(cursor: string, sort: ActionListSort): ActionSortKey | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const c = Cursor.safeParse(parsed);
  if (!c.success || c.data.s !== sort || !isRealInstant(c.data.t)) return null;
  const { s: _sort, ...key } = c.data;
  return key;
}

/** SQL order for `sort`; `distance` reads in `recent` order and is sorted in memory. */
export function actionOrderBy(sort: ActionListSort): SQL[] {
  if (sort === 'oldest') return [asc(item_actions.updated_at), asc(item_actions.action_id)];
  const recent = [desc(item_actions.updated_at), desc(item_actions.action_id)];
  return sort === 'match_score' ? [desc(scoreKey()), ...recent] : recent;
}

/** Rows after the cursor, as SQL. Not for `distance`, which has no column. */
export function actionCursorCondition(sort: Exclude<ActionListSort, 'distance'>, key: ActionSortKey): SQL {
  const t = sql`${key.t}::timestamptz`;
  const i = sql`${key.i}::uuid`;
  if (sort === 'oldest') return sql`(${item_actions.updated_at}, ${item_actions.action_id}) > (${t}, ${i})`;
  if (sort === 'recent') return sql`(${item_actions.updated_at}, ${item_actions.action_id}) < (${t}, ${i})`;
  const k = key.k ?? null;
  const score = k === null ? sql`'-infinity'::real` : sql`${k}::real`;
  return sql`(${scoreKey()}, ${item_actions.updated_at}, ${item_actions.action_id}) < (${score}, ${t}, ${i})`;
}

/** -1, 0 or 1 as `a` sorts before, with or after `b`. */
function ascending<T extends string | number>(a: T, b: T): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

const byString = (a: string, b: string) => ascending(a, b);

/**
 * In-memory order for `sort`, the same as the SQL one: negative when `a` comes
 * first. `t` is a fixed-width UTC string and `i` a lowercase uuid, so string
 * order is time order and Postgres uuid order.
 */
export function compareActionKeys(sort: ActionListSort, a: ActionSortKey, b: ActionSortKey): number {
  const recent = byString(b.t, a.t) || byString(b.i, a.i);
  if (sort === 'oldest') return -recent;
  if (sort === 'match_score') {
    const ka = a.k ?? -Infinity;
    const kb = b.k ?? -Infinity;
    return ascending(kb, ka) || recent;
  }
  if (sort === 'distance') {
    const da = a.d ?? Infinity;
    const db = b.d ?? Infinity;
    return ascending(da, db) || recent;
  }
  return recent;
}

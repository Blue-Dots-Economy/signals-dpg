import { fetchMyActions, type FetchMyActionsQuery, type FetchMyActionsResponse } from './action-api';

/**
 * Numbered pages over `GET /api/v1/actions`, which pages by cursor only.
 *
 * The cursor that opens each page is remembered per filter, so moving to the
 * next or previous page is one request. A page with no remembered cursor (a
 * deep link, or a jump past the next page) is reached by reading forward from
 * the nearest known one in steps of up to 100 rows with no extras, then
 * reading the page itself with the full query. A cursor the walk has already
 * seen ends it, so a server that keeps answering the same cursor cannot loop.
 */

const WALK_STEP = 100;
/** Filters whose cursors are kept; the oldest is dropped past this. */
const MAX_FILTERS = 20;

/** Per filter: page number → the cursor that opens it (page 1 has none). */
const cursorsByFilter = new Map<string, Map<number, string>>();

const filterKeyOf = (query: FetchMyActionsQuery) => JSON.stringify({ ...query, cursor: undefined });

function cursorsFor(key: string): Map<number, string> {
  let cursors = cursorsByFilter.get(key);
  if (!cursors) {
    cursors = new Map();
    cursorsByFilter.set(key, cursors);
    if (cursorsByFilter.size > MAX_FILTERS) {
      const oldest = cursorsByFilter.keys().next().value;
      if (oldest !== undefined) cursorsByFilter.delete(oldest);
    }
  }
  return cursors;
}

/** Forgets every remembered cursor. For tests. */
export function resetActionCursors(): void {
  cursorsByFilter.clear();
}

/**
 * Page `page` (1-based) of `query`, `query.limit` rows a page. A page past the
 * end answers no rows, with the rows found as `total`.
 */
export async function fetchActionsPage(
  query: FetchMyActionsQuery,
  page: number,
  signal?: AbortSignal,
): Promise<FetchMyActionsResponse> {
  const per = query.limit ?? 20;
  const cursors = cursorsFor(filterKeyOf(query));

  let from = 1;
  for (let p = page; p > 1; p--) {
    if (cursors.has(p)) {
      from = p;
      break;
    }
  }
  let cursor = from > 1 ? cursors.get(from) : undefined;

  if (from < page) {
    const { include: _include, ...filters } = query;
    const seen = new Set<string>(cursor ? [cursor] : []);
    let remaining = (page - from) * per;
    while (remaining > 0) {
      const step = await fetchMyActions({ ...filters, limit: Math.min(WALK_STEP, remaining), cursor }, signal);
      remaining -= step.data.length;
      const next = step.next_cursor;
      if (!next || step.data.length === 0 || seen.has(next)) {
        return { data: [], total: (page - 1) * per - Math.max(remaining, 0) };
      }
      seen.add(next);
      cursor = next;
    }
    if (cursor) cursors.set(page, cursor);
  }

  const res = await fetchMyActions({ ...query, cursor }, signal);
  if (res.next_cursor) cursors.set(page + 1, res.next_cursor);
  return res;
}

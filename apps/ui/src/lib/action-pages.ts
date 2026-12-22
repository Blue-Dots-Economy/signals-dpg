import axios from 'axios';
import type { QueryClient } from '@tanstack/react-query';
import { fetchMyActions, type FetchMyActionsQuery, type FetchMyActionsResponse } from './action-api';

/**
 * Numbered pages over `GET /api/v1/actions`, which pages by cursor only.
 *
 * The cursor that opens each page is remembered per filter, so moving to the
 * next or previous page is one request. A page with no remembered cursor (a
 * deep link, or a jump past the next page) is reached by reading forward from
 * the nearest known one in steps of whole pages, up to 100 rows each, with no
 * extras, then reading the page itself with the full query. A cursor the walk
 * has already seen ends it, so a server that keeps answering the same cursor
 * cannot loop.
 *
 * Cursors go stale when rows move between pages, so they are forgotten when an
 * actions query is invalidated (after every action or status change), when the
 * API refuses one, and on sign-out.
 */

const WALK_STEP_ROWS = 100;
/** Most requests one walk makes; past this it stops at the furthest page reached. */
const MAX_WALK_REQUESTS = 20;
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

/** Forgets every remembered cursor (sign-out, tests). */
export function resetActionCursors(): void {
  cursorsByFilter.clear();
}

/**
 * Forgets every remembered cursor whenever a query under the `actions` key is
 * invalidated, which every action and status change does. A poll's refetch is
 * not an invalidation and keeps them. Returns the unsubscribe.
 */
export function forgetActionCursorsOnInvalidate(client: QueryClient): () => void {
  return client.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'invalidate' && event.query.queryKey[0] === 'actions') {
      resetActionCursors();
    }
  });
}

/** One page of actions, with the page it is: a request past the end or the walk cap lands earlier. */
export type ActionsPage = FetchMyActionsResponse & { page: number };

function isInvalidCursor(err: unknown): boolean {
  if (!axios.isAxiosError(err) || err.response?.status !== 400) return false;
  const body = (err.response.data ?? {}) as { code?: unknown; error?: unknown };
  return body.code === 'invalid_cursor' || body.error === 'INVALID_CURSOR';
}

/**
 * Page `page` (1-based) of `query`, `query.limit` rows a page. A page past the
 * end lands on the last page, and a walk that hits the request cap lands on
 * the furthest page it reached; `page` in the answer says which. A cursor the
 * API refuses (`INVALID_CURSOR`) drops the filter's cursors and the read
 * starts again from page 1, once.
 */
export async function fetchActionsPage(
  query: FetchMyActionsQuery,
  page: number,
  signal?: AbortSignal,
): Promise<ActionsPage> {
  const key = filterKeyOf(query);
  try {
    return await readPage(query, page, cursorsFor(key), signal);
  } catch (err) {
    if (!isInvalidCursor(err)) throw err;
    cursorsByFilter.delete(key);
    return readPage(query, page, cursorsFor(key), signal);
  }
}

async function readPage(
  query: FetchMyActionsQuery,
  page: number,
  cursors: Map<number, string>,
  signal?: AbortSignal,
): Promise<ActionsPage> {
  const landed = await walkTo(query, page, cursors, signal);
  const cursor = landed > 1 ? cursors.get(landed) : undefined;
  const res = await fetchMyActions({ ...query, cursor }, signal);
  if (res.next_cursor) cursors.set(landed + 1, res.next_cursor);
  return { ...res, page: landed };
}

/** The furthest page at or before `page` whose opening cursor is known. */
function knownStart(cursors: Map<number, string>, page: number): number {
  for (let p = page; p > 1; p--) {
    if (cursors.has(p)) return p;
  }
  return 1;
}

/**
 * Reads forward to `page`, remembering the cursor of every page boundary it
 * crosses, and answers the page to read: `page` itself, the last page when the
 * data ends first, or the furthest page reached when the request cap is hit.
 */
async function walkTo(
  query: FetchMyActionsQuery,
  page: number,
  cursors: Map<number, string>,
  signal?: AbortSignal,
): Promise<number> {
  const per = query.limit ?? 20;
  const { include: _include, ...filters } = query;
  const pagesPerStep = Math.max(1, Math.floor(WALK_STEP_ROWS / per));
  let at = knownStart(cursors, page);
  let cursor = at > 1 ? cursors.get(at) : undefined;
  const seen = new Set<string>(cursor ? [cursor] : []);

  for (let requests = 0; at < page; requests++) {
    if (requests >= MAX_WALK_REQUESTS) return at;
    const pages = Math.min(pagesPerStep, page - at);
    const step = await fetchMyActions({ ...filters, limit: pages * per, cursor }, signal);
    const next = step.next_cursor;
    if (next && seen.has(next)) return at;
    if (next && step.data.length === pages * per) {
      seen.add(next);
      at += pages;
      cursors.set(at, next);
      cursor = next;
      continue;
    }
    // The data ends inside this step: land on the page that holds its last row.
    const last = at + Math.max(1, Math.ceil(step.data.length / per)) - 1;
    if (last === at || requests + 1 >= MAX_WALK_REQUESTS) return at;
    const head = await fetchMyActions({ ...filters, limit: (last - at) * per, cursor }, signal);
    if (!head.next_cursor || seen.has(head.next_cursor)) return at;
    cursors.set(last, head.next_cursor);
    return last;
  }
  return at;
}

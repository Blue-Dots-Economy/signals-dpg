import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Action, FetchMyActionsQuery, FetchMyActionsResponse } from './action-api';

const fetchMyActions = vi.fn<(q: FetchMyActionsQuery, signal?: AbortSignal) => Promise<FetchMyActionsResponse>>();
vi.mock('./action-api', () => ({ fetchMyActions: (q: FetchMyActionsQuery, s?: AbortSignal) => fetchMyActions(q, s) }));

import { fetchActionsPage, resetActionCursors } from './action-pages';

const row = (n: number) => ({ action_id: `a${n}` }) as Action;

/** A server over `count` rows whose cursor is the offset after the page. */
function serve(count: number) {
  fetchMyActions.mockImplementation(async (q) => {
    const from = q.cursor ? Number(q.cursor.slice(1)) : 0;
    const to = Math.min(from + (q.limit ?? 20), count);
    return {
      data: Array.from({ length: to - from }, (_, i) => row(from + i)),
      ...(to < count ? { next_cursor: `c${to}` } : {}),
      ...(q.include?.includes('total') ? { total: count } : {}),
    };
  });
}

const QUERY: FetchMyActionsQuery = { ownership_role: 'all', sort: 'recent', limit: 10, include: ['counts', 'total'] };

beforeEach(() => {
  fetchMyActions.mockReset();
  resetActionCursors();
});

describe('fetchActionsPage', () => {
  it('reads page 1 with no cursor, as the query says', async () => {
    serve(35);
    const res = await fetchActionsPage(QUERY, 1);
    expect(fetchMyActions).toHaveBeenCalledTimes(1);
    expect(fetchMyActions.mock.calls[0]![0]).toEqual(QUERY);
    expect(res.data.map((a) => a.action_id)).toEqual(Array.from({ length: 10 }, (_, i) => `a${i}`));
    expect(res.total).toBe(35);
  });

  it('pages across cursors: the next page uses the cursor the last one returned', async () => {
    serve(35);
    await fetchActionsPage(QUERY, 1);
    const res = await fetchActionsPage(QUERY, 2);
    expect(fetchMyActions).toHaveBeenCalledTimes(2);
    expect(fetchMyActions.mock.calls[1]![0]).toEqual({ ...QUERY, cursor: 'c10' });
    expect(res.data[0]?.action_id).toBe('a10');
  });

  it('walks to a page it has no cursor for in steps of up to 100 rows, without the extras', async () => {
    serve(500);
    const res = await fetchActionsPage(QUERY, 25);
    const calls = fetchMyActions.mock.calls.map((c) => c[0]);
    expect(calls.slice(0, 3).map((c) => [c.limit, c.cursor, c.include])).toEqual([
      [100, undefined, undefined],
      [100, 'c100', undefined],
      [40, 'c200', undefined],
    ]);
    expect(calls[3]).toEqual({ ...QUERY, cursor: 'c240' });
    expect(res.data[0]?.action_id).toBe('a240');
  });

  it('keeps cursors per filter: another filter starts again from the top', async () => {
    serve(35);
    await fetchActionsPage(QUERY, 1);
    await fetchActionsPage({ ...QUERY, q: 'asha' }, 2);
    expect(fetchMyActions.mock.calls[1]![0]).toMatchObject({ q: 'asha', limit: 10, cursor: undefined });
  });

  it('answers a page past the end empty, with the rows it found as the total', async () => {
    serve(15);
    const res = await fetchActionsPage(QUERY, 4);
    expect(res).toEqual({ data: [], total: 15 });
  });

  it('stops on a cursor it has seen before instead of looping', async () => {
    fetchMyActions.mockImplementation(async () => ({ data: [row(0)], next_cursor: 'same' }));
    const res = await fetchActionsPage({ ...QUERY, limit: 1 }, 5);
    expect(res.data).toEqual([]);
    expect(fetchMyActions.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { QueryClient } from '@tanstack/react-query';
import type { Action, FetchMyActionsQuery, FetchMyActionsResponse } from './action-api';

const fetchMyActions = vi.fn<(q: FetchMyActionsQuery, signal?: AbortSignal) => Promise<FetchMyActionsResponse>>();
vi.mock('./action-api', () => ({ fetchMyActions: (q: FetchMyActionsQuery, s?: AbortSignal) => fetchMyActions(q, s) }));

import { fetchActionsPage, forgetActionCursorsOnInvalidate, resetActionCursors } from './action-pages';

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
      ...(q.include?.includes('counts') ? { counts: { all: count, needs_response: 0, ready_to_export: 0, sent: 0 } } : {}),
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
    expect(res.page).toBe(2);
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

  it('lands a page past the end on the last page, read with the full query so counts stay', async () => {
    serve(35);
    const res = await fetchActionsPage(QUERY, 9);
    expect(res.page).toBe(4);
    expect(res.data.map((a) => a.action_id)).toEqual(['a30', 'a31', 'a32', 'a33', 'a34']);
    expect(res.total).toBe(35);
    expect(res.counts?.all).toBe(35);
    // The cursor of the page it landed on is remembered.
    fetchMyActions.mockClear();
    await fetchActionsPage(QUERY, 4);
    expect(fetchMyActions.mock.calls.map((c) => c[0].cursor)).toEqual(['c30']);
  });

  it('lands on the last full page when the data ends on a page boundary', async () => {
    serve(30);
    const res = await fetchActionsPage(QUERY, 9);
    expect(res.page).toBe(3);
    expect(res.data[0]?.action_id).toBe('a20');
  });

  it('caps a forward walk at 20 requests and lands on the furthest page reached', async () => {
    serve(100_000);
    const res = await fetchActionsPage(QUERY, 1000);
    const walk = fetchMyActions.mock.calls.filter((c) => c[0].include === undefined);
    expect(walk).toHaveLength(20);
    expect(res.page).toBe(201);
    expect(res.data[0]?.action_id).toBe('a2000');
    expect(res.counts?.all).toBe(100_000);
  });

  it('stops on a cursor it has seen before instead of looping', async () => {
    fetchMyActions.mockImplementation(async () => ({ data: [row(0)], next_cursor: 'same' }));
    const res = await fetchActionsPage({ ...QUERY, limit: 1 }, 5);
    expect(res.page).toBeLessThan(5);
    expect(fetchMyActions.mock.calls.length).toBeLessThanOrEqual(4);
  });
});

/** A 400 problem as `GET /actions` answers a cursor it cannot read. */
const invalidCursor = (
  data: unknown = { code: 'invalid_cursor', error: 'INVALID_CURSOR', message: 'bad cursor' },
) =>
  new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });

describe('fetchActionsPage: walk edges', () => {
  it('uses 20 rows a page when the query sets no limit', async () => {
    serve(100);
    const res = await fetchActionsPage({ ownership_role: 'all' }, 3);
    expect(fetchMyActions.mock.calls[0]![0]).toMatchObject({ limit: 40, cursor: undefined });
    expect(res.data[0]?.action_id).toBe('a40');
    expect(res.page).toBe(3);
  });

  it('treats a step that came back short as the end, even with a next cursor', async () => {
    // A server that hands back fewer rows than asked (with a cursor) must not
    // be taken as a full step: the walk lands on the page holding the last row.
    fetchMyActions.mockImplementation(async (q) => {
      const from = q.cursor ? Number(q.cursor.slice(1)) : 0;
      const take = from === 0 && q.limit === 30 ? 15 : Math.min(q.limit ?? 20, 15 - from);
      return { data: Array.from({ length: Math.max(0, take) }, (_, i) => row(from + i)), next_cursor: `c${from + take}` };
    });
    const res = await fetchActionsPage({ ...QUERY, include: undefined }, 4);
    expect(res.page).toBe(2);
    expect(res.data[0]?.action_id).toBe('a10');
  });

  it('stays on the page it reached when the head read gives no cursor for the last page', async () => {
    fetchMyActions.mockImplementation(async (q) => {
      if (!q.cursor && q.limit === 30) return { data: Array.from({ length: 15 }, (_, i) => row(i)) };
      return { data: Array.from({ length: Math.min(q.limit ?? 20, 15) }, (_, i) => row(i)) };
    });
    const res = await fetchActionsPage({ ...QUERY, include: undefined }, 4);
    expect(res.page).toBe(1);
    expect(fetchMyActions.mock.calls.at(-1)![0].cursor).toBeUndefined();
  });
});

describe('fetchActionsPage: remembered filters', () => {
  /** QUERY with a different `q`, so each is its own filter. */
  const other = (n: number): FetchMyActionsQuery => ({ ...QUERY, q: `name${n}` });

  it('keeps cursors for the last 20 filters it read', async () => {
    serve(35);
    await fetchActionsPage(QUERY, 2);
    for (let n = 0; n < 19; n++) await fetchActionsPage(other(n), 1);
    fetchMyActions.mockClear();

    await fetchActionsPage(QUERY, 2);

    expect(fetchMyActions.mock.calls.map((c) => c[0].cursor)).toEqual(['c10']);
  });

  it('forgets the oldest filter once more than 20 have been read', async () => {
    serve(35);
    await fetchActionsPage(QUERY, 2);
    for (let n = 0; n < 20; n++) await fetchActionsPage(other(n), 1);
    fetchMyActions.mockClear();

    await fetchActionsPage(QUERY, 2);

    // Walked from page 1 again: the page-2 cursor was evicted.
    expect(fetchMyActions.mock.calls[0]![0].cursor).toBeUndefined();
  });
});

describe('fetchActionsPage: rejected cursors', () => {
  it('forgets the filter\'s cursors on INVALID_CURSOR and reads again from page 1', async () => {
    serve(35);
    await fetchActionsPage(QUERY, 1); // remembers c10 for page 2
    fetchMyActions.mockClear();
    const ok = fetchMyActions.getMockImplementation()!;
    fetchMyActions.mockImplementationOnce(async () => {
      throw invalidCursor();
    });
    fetchMyActions.mockImplementation(ok);

    const res = await fetchActionsPage(QUERY, 2);

    expect(res.data[0]?.action_id).toBe('a10');
    const cursors = fetchMyActions.mock.calls.map((c) => c[0].cursor);
    expect(cursors[0]).toBe('c10');
    // The retry walks from the top: no remembered cursor is reused.
    expect(cursors[1]).toBeUndefined();
  });

  it('surfaces the error when the read from page 1 is refused too', async () => {
    fetchMyActions.mockImplementation(async () => {
      throw invalidCursor();
    });
    await expect(fetchActionsPage(QUERY, 1)).rejects.toMatchObject({ response: { status: 400 } });
    expect(fetchMyActions).toHaveBeenCalledTimes(2);
  });

  it('also recognises INVALID_CURSOR from the error alias alone', async () => {
    serve(35);
    await fetchActionsPage(QUERY, 2);
    const ok = fetchMyActions.getMockImplementation()!;
    const refused = invalidCursor({ error: 'INVALID_CURSOR' });
    fetchMyActions.mockImplementationOnce(async () => {
      throw refused;
    });
    fetchMyActions.mockImplementation(ok);

    await expect(fetchActionsPage(QUERY, 2)).resolves.toMatchObject({ page: 2 });
  });

  it('rethrows a 400 that is not about the cursor, or has no body, without retrying', async () => {
    const otherCode = invalidCursor({ code: 'invalid_query', error: 'INVALID_QUERY' });
    fetchMyActions.mockRejectedValueOnce(otherCode);
    await expect(fetchActionsPage(QUERY, 1)).rejects.toBe(otherCode);

    const noBody = invalidCursor(null);
    fetchMyActions.mockRejectedValueOnce(noBody);
    await expect(fetchActionsPage(QUERY, 1)).rejects.toBe(noBody);

    expect(fetchMyActions).toHaveBeenCalledTimes(2);
  });

  it('rethrows any other failure without retrying', async () => {
    const boom = new Error('offline');
    fetchMyActions.mockRejectedValue(boom);
    await expect(fetchActionsPage(QUERY, 1)).rejects.toBe(boom);
    expect(fetchMyActions).toHaveBeenCalledTimes(1);
  });
});

describe('forgetActionCursorsOnInvalidate', () => {
  it('drops remembered cursors when an actions query is invalidated, not on other keys or refetches', async () => {
    serve(35);
    const client = new QueryClient();
    const stop = forgetActionCursorsOnInvalidate(client);
    client.setQueryData(['actions', 'list', QUERY, 2], { data: [] });
    client.setQueryData(['my-items', 'blue_dot'], []);

    await fetchActionsPage(QUERY, 1);
    await client.invalidateQueries({ queryKey: ['my-items'] });
    fetchMyActions.mockClear();
    await fetchActionsPage(QUERY, 2);
    expect(fetchMyActions.mock.calls.map((c) => c[0].cursor)).toEqual(['c10']);

    await client.invalidateQueries({ queryKey: ['actions'] });
    fetchMyActions.mockClear();
    await fetchActionsPage(QUERY, 2);
    // Walked again from page 1: the old page-2 cursor is gone.
    expect(fetchMyActions.mock.calls[0]![0]).toMatchObject({ cursor: undefined, limit: 10 });

    stop();
    await fetchActionsPage(QUERY, 1);
    await client.invalidateQueries({ queryKey: ['actions'] });
    fetchMyActions.mockClear();
    await fetchActionsPage(QUERY, 2);
    expect(fetchMyActions.mock.calls.map((c) => c[0].cursor)).toEqual(['c10']);
  });
});

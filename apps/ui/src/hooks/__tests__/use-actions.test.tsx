import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useActions, useReceivedActions, useInitiatedActions, useOwnedActionsPage } from '../use-actions';

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ isAuthenticated: true }),
}));

vi.mock('@/lib/action-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/action-api')>('@/lib/action-api');
  return { ...actual, fetchMyActions: vi.fn() };
});
import { fetchMyActions } from '@/lib/action-api';
import { resetActionCursors } from '@/lib/action-pages';

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe('useActions (#439: extended with itemId/status/sort/facets)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('forwards itemId/status/sort into the fetchMyActions query, and still drops a page-sized default limit', async () => {
    vi.mocked(fetchMyActions).mockResolvedValue({ data: [] });
    renderHook(
      () =>
        useActions('received', {
          itemId: 'profile-999',
          status: 'accepted',
          sort: 'recent',
          enabled: true,
        }),
      { wrapper },
    );
    await waitFor(() => expect(fetchMyActions).toHaveBeenCalled());
    expect(fetchMyActions).toHaveBeenCalledWith(
      expect.objectContaining({
        ownership_role: 'received',
        item_id: 'profile-999',
        action_status: 'accepted',
        sort: 'recent',
        limit: 20,
      }),
      expect.anything(),
    );
  });

  it('keeps working unchanged for the plain "all" pair-check call sites (home-page/public-profile-page)', async () => {
    vi.mocked(fetchMyActions).mockResolvedValue({ data: [] });
    renderHook(() => useActions('all', { enabled: true }), { wrapper });
    await waitFor(() => expect(fetchMyActions).toHaveBeenCalled());
    expect(fetchMyActions).toHaveBeenCalledWith(
      expect.objectContaining({ ownership_role: 'all' }),
      expect.anything(),
    );
    expect(vi.mocked(fetchMyActions).mock.calls[0]![0]).not.toHaveProperty('cursor');
  });
});

describe('useReceivedActions (#439 per-profile scoping + infinite paging)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('forwards item_id, sort, and action_status into the fetchMyActions query', async () => {
    vi.mocked(fetchMyActions).mockResolvedValue({ data: [] });
    renderHook(
      () =>
        useReceivedActions('profile-123', {
          status: ['created', 'pending'],
          sort: 'oldest',
        }),
      { wrapper },
    );
    await waitFor(() => expect(fetchMyActions).toHaveBeenCalled());
    expect(fetchMyActions).toHaveBeenCalledWith(
      expect.objectContaining({
        ownership_role: 'received',
        item_id: 'profile-123',
        action_status: ['created', 'pending'],
        sort: 'oldest',
      }),
      expect.anything(),
    );
  });

  it('asks for the next page with the cursor the last page returned', async () => {
    vi.mocked(fetchMyActions).mockImplementation(async (q) =>
      q?.cursor ? { data: [] } : { data: [{ action_id: 'a1' } as never], next_cursor: 'c2' },
    );
    const { result } = renderHook(() => useReceivedActions('profile-123'), { wrapper });
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    expect(fetchMyActions).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: undefined, limit: 20 }),
      expect.anything(),
    );

    act(() => {
      result.current.fetchNextPage();
    });

    await waitFor(() =>
      expect(fetchMyActions).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: 'c2', limit: 20 }),
        expect.anything(),
      ),
    );
    await waitFor(() => expect(result.current.hasNextPage).toBe(false));
  });

  it('stops paging on the last page (no next_cursor)', async () => {
    vi.mocked(fetchMyActions).mockResolvedValue({ data: [{ action_id: 'a1' } as never] });
    const { result } = renderHook(() => useReceivedActions('profile-123'), { wrapper });
    await waitFor(() => expect(fetchMyActions).toHaveBeenCalled());
    expect(result.current.hasNextPage).toBe(false);
  });

  it('stops paging when the server repeats a cursor it already sent', async () => {
    vi.mocked(fetchMyActions).mockResolvedValue({ data: [{ action_id: 'a1' } as never], next_cursor: 'same' });
    const { result } = renderHook(() => useReceivedActions('profile-123'), { wrapper });
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));

    act(() => {
      result.current.fetchNextPage();
    });

    await waitFor(() => expect(fetchMyActions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.hasNextPage).toBe(false));
  });

  it('does not fetch when itemId is null (no live profile scoped yet)', () => {
    renderHook(() => useReceivedActions(null), { wrapper });
    expect(fetchMyActions).not.toHaveBeenCalled();
  });
});

describe('useInitiatedActions (#439 per-profile scoping + infinite paging)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('forwards ownership_role=initiated and item_id', async () => {
    vi.mocked(fetchMyActions).mockResolvedValue({ data: [] });
    renderHook(() => useInitiatedActions('profile-abc', { sort: 'match_score' }), { wrapper });
    await waitFor(() => expect(fetchMyActions).toHaveBeenCalled());
    expect(fetchMyActions).toHaveBeenCalledWith(
      expect.objectContaining({
        ownership_role: 'initiated',
        item_id: 'profile-abc',
        sort: 'match_score',
      }),
      expect.anything(),
    );
  });
});

describe('useOwnedActionsPage (My Actions revamp)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetActionCursors();
  });

  const query = { ownership_role: 'all' as const, item_ids: ['p1'], q: 'asha', limit: 25, include: ['counts' as const, 'total' as const] };

  it('page 1 fetches exactly the query it is given, with no cursor', async () => {
    vi.mocked(fetchMyActions).mockResolvedValue({ data: [], total: 0 });
    const { result } = renderHook(() => useOwnedActionsPage(query, 1), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchMyActions).toHaveBeenCalledWith({ ...query, cursor: undefined }, expect.anything());
    expect(result.current.data).toEqual({ data: [], total: 0, page: 1 });
  });

  it('page 2 reads on from the cursor page 1 returned', async () => {
    vi.mocked(fetchMyActions).mockImplementation(async (q) =>
      q?.cursor ? { data: [], total: 30 } : { data: [], next_cursor: 'c2', total: 30 },
    );
    const { result, rerender } = renderHook(({ page }) => useOwnedActionsPage(query, page), {
      wrapper,
      initialProps: { page: 1 },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    rerender({ page: 2 });
    await waitFor(() =>
      expect(fetchMyActions).toHaveBeenLastCalledWith({ ...query, cursor: 'c2' }, expect.anything()),
    );
    expect(fetchMyActions).toHaveBeenCalledTimes(2);
  });

  it('stays idle while disabled', async () => {
    renderHook(() => useOwnedActionsPage({ ownership_role: 'all' }, 1, false), { wrapper });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMyActions).not.toHaveBeenCalled();
  });
});

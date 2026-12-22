import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DotNetworkSchema } from '@/engine/types';
import type { Item } from '@/lib/item-api';
import { useMyItems } from './use-my-items';

vi.mock('@/lib/item-api', () => ({ fetchAllItems: vi.fn() }));
let sessionScope: { kind: 'child'; identity_id: string; label: string } | null = null;
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', sessionScope } }) }));
import { fetchAllItems } from '@/lib/item-api';

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const item = (id: string, domain: string): Item =>
  ({ item_id: id, item_domain: domain } as unknown as Item);

const network = {
  id: 'blue_dot',
  domains: [
    { id: 'student', item_schemas: { 'profile_1.0': {} } },
    { id: 'mentor', item_schemas: { 'profile_1.0': {} } },
  ],
} as unknown as DotNetworkSchema;

describe('useMyItems', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionScope = null;
  });

  it('flattens my items across the network domains', async () => {
    vi.mocked(fetchAllItems).mockImplementation(async (q) =>
      q.item_domain === 'student' ? [item('a', 'student')] : [item('b', 'mentor')],
    );
    const { result } = renderHook(() => useMyItems(network), { wrapper });
    await waitFor(() => expect(result.current.data.length).toBe(2));
    expect(result.current.data.map((i) => i.item_id).sort()).toEqual(['a', 'b']);
    // No page-size cap: fetchAllItems pages through everything.
    expect(fetchAllItems).toHaveBeenCalledWith(
      expect.not.objectContaining({ limit: expect.anything() }),
      expect.anything(),
    );
    // The owner's own list, with private fields and the verification view, as
    // the old owner read sent them.
    expect(fetchAllItems).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: 'u1',
        reveal: ['private_state'],
        include: ['verification'],
      }),
      expect.anything(),
    );
    expect(fetchAllItems).toHaveBeenCalledWith(
      expect.not.objectContaining({ created_by_me: expect.anything() }),
      expect.anything(),
    );
    expect(result.current.isFetched).toBe(true);
  });

  it('is disabled (no fetch) when network is null', () => {
    renderHook(() => useMyItems(null), { wrapper });
    expect(fetchAllItems).not.toHaveBeenCalled();
  });

  it('returns the same empty list on every render while there are no items', () => {
    const { result, rerender } = renderHook(() => useMyItems(null), { wrapper });
    const first = result.current.data;
    rerender();
    expect(result.current.data).toBe(first);
  });
});

describe("useMyItems — a child's own session (#1111)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionScope = { kind: 'child', identity_id: 'c-1', label: 'Asha' };
  });

  it('reads the whole network in one reveal, so the guardian is asked once', async () => {
    vi.mocked(fetchAllItems).mockResolvedValue([item('a', 'student')]);
    const { result } = renderHook(() => useMyItems(network), { wrapper });
    await waitFor(() => expect(result.current.data.length).toBe(1));
    expect(fetchAllItems).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchAllItems).mock.calls[0]![0]).toEqual({
      item_network: 'blue_dot',
      account_id: 'u1',
      reveal: ['private_state'],
      include: ['verification'],
    });
  });

  it('a refused or cancelled guardian code is an error, not an empty list', async () => {
    vi.mocked(fetchAllItems).mockRejectedValue({ response: { status: 428, data: { error: 'GUARDIAN_OTP_REQUIRED' } } });
    const { result } = renderHook(() => useMyItems(network), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toEqual([]);
  });
});

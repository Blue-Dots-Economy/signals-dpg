import * as React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DotNetworkSchema } from '@/engine/types';
import { useEditItem } from './use-edit-item';

vi.mock('@/lib/item-api', () => ({ getItem: vi.fn() }));
let sessionScope: { kind: 'child'; identity_id: string; label: string } | null = null;
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1', sessionScope } }) }));
import { getItem, type EditableItem } from '@/lib/item-api';

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const item = (id: string, network = 'blue_dot'): EditableItem =>
  ({ item_id: id, item_network: network, item_domain: 'mentor', item_state: {}, etag: '"3-ab"' } as unknown as EditableItem);

const network = {
  id: 'blue_dot',
  domains: [
    { id: 'student', item_schemas: { 'profile_1.0': {} } },
    { id: 'mentor', item_schemas: { 'profile_1.0': {} } },
  ],
} as unknown as DotNetworkSchema;

describe('useEditItem', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads the item by id with its private fields, verification and ETag', async () => {
    vi.mocked(getItem).mockResolvedValue(item('x'));
    const { result } = renderHook(() => useEditItem(network, 'x'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.item_id).toBe('x');
    expect(result.current.data?.etag).toBe('"3-ab"');
    expect(getItem).toHaveBeenCalledWith(
      'x',
      { include: ['verification'], reveal: ['private_state'] },
      expect.anything(),
    );
  });

  it('returns null when the caller cannot see the item', async () => {
    vi.mocked(getItem).mockResolvedValue(null);
    const { result } = renderHook(() => useEditItem(network, 'missing'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it('returns null for an item of another network', async () => {
    vi.mocked(getItem).mockResolvedValue(item('x', 'purple_dot'));
    const { result } = renderHook(() => useEditItem(network, 'x'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it('is disabled (no fetch) when itemId is null', () => {
    renderHook(() => useEditItem(network, null), { wrapper });
    expect(getItem).not.toHaveBeenCalled();
  });
});

describe("useEditItem — a child's own session (#1111)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionScope = { kind: 'child', identity_id: 'c-1', label: 'Asha' };
  });
  afterEach(() => {
    sessionScope = null;
  });

  it('reveals once per opening of the editor; later reads are plain and keep the revealed private fields', async () => {
    vi.mocked(getItem)
      .mockResolvedValueOnce({ ...item('x'), item_state: { name: 'Asha', phone: '98' } })
      .mockResolvedValueOnce({ ...item('x'), etag: '"4-cd"', item_state: { name: 'Asha K' } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const local = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useEditItem(network, 'x'), { wrapper: local });
    await waitFor(() => expect(result.current.data?.etag).toBe('"3-ab"'));
    expect(vi.mocked(getItem).mock.calls[0]![1]).toEqual({ include: ['verification'], reveal: ['private_state'] });

    // A save drops the cached copy, or a 412 refetches: no second code.
    await result.current.refetch();
    await waitFor(() => expect(result.current.data?.etag).toBe('"4-cd"'));
    expect(vi.mocked(getItem).mock.calls[1]![1]).toEqual({ include: ['verification'] });
    expect(result.current.data?.item_state).toEqual({ name: 'Asha K', phone: '98' });
  });

  it('a fresh opening of the editor reveals again', async () => {
    vi.mocked(getItem).mockResolvedValue(item('x'));
    const first = renderHook(() => useEditItem(network, 'x'), { wrapper });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    first.unmount();
    const second = renderHook(() => useEditItem(network, 'x'), { wrapper });
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));
    expect(vi.mocked(getItem).mock.calls.map((c) => c[1])).toEqual([
      { include: ['verification'], reveal: ['private_state'] },
      { include: ['verification'], reveal: ['private_state'] },
    ]);
  });
});

import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DotNetworkSchema } from '@/engine/types';
import { useEditItem } from './use-edit-item';

vi.mock('@/lib/item-api', () => ({ getItem: vi.fn() }));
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

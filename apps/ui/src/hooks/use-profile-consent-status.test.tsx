import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DotNetworkSchema } from '@/engine/types';
import { consentedItemIds, useProfileConsentStatus } from './use-profile-consent-status';
import type { ConsentRecord } from '@dpg/schemas';

vi.mock('@/lib/consent-api', () => ({ listConsent: vi.fn() }));
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
import { listConsent } from '@/lib/consent-api';

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function rec(itemId: string | null, over: Partial<ConsentRecord> = {}): ConsentRecord {
  return {
    category: 'profile_creation',
    item_id: itemId,
    decision: 'given',
    is_current: true,
    ...over,
  } as ConsentRecord;
}

const network = { id: 'blue_dot', domains: [] } as unknown as DotNetworkSchema;

describe('useProfileConsentStatus', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns a Set of consented item ids', async () => {
    vi.mocked(listConsent).mockResolvedValue([rec('a'), rec('b')]);
    const { result } = renderHook(() => useProfileConsentStatus(network), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data instanceof Set).toBe(true);
    expect([...(result.current.data ?? [])].sort()).toEqual(['a', 'b']);
    expect(listConsent).toHaveBeenCalledWith({ network: 'blue_dot', categories: ['profile_creation'], latest: true });
  });

  it('leaves out a withdrawn, an out-of-date or a non-profile record', () => {
    const ids = consentedItemIds([
      rec('a'),
      rec('b', { decision: 'withdrawn' }),
      rec('c', { is_current: false }),
      rec('d', { category: 'privacy' }),
      rec(null),
    ]);
    expect([...ids]).toEqual(['a']);
  });

  it('is disabled (no fetch) when network is null', () => {
    renderHook(() => useProfileConsentStatus(null), { wrapper });
    expect(listConsent).not.toHaveBeenCalled();
  });
});

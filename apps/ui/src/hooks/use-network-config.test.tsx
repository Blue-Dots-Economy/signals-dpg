import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DotNetworkSchema } from '@/engine/types';
import i18n from '@/i18n';
import { useNetworkConfig, useNetworkConfigs, useResolvedNetwork } from './use-network-config';

vi.mock('@/lib/network-labels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/network-labels')>()),
  fetchNetworkLabels: vi.fn(),
}));
import { fetchNetworkLabels } from '@/lib/network-labels';

vi.mock('@/lib/network-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/network-api')>()),
  fetchSchemaEntries: vi.fn(),
}));
import { fetchSchemaEntries, type CachedSchemaEntry } from '@/lib/network-api';

function wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const cfg = (id: string): DotNetworkSchema =>
  ({ id, domains: [] } as unknown as DotNetworkSchema);
const entry = (id: string): CachedSchemaEntry =>
  ({ cache_key: id, kind: 'network_config', network: id, schema: cfg(id) });

beforeEach(() => {
  vi.mocked(fetchNetworkLabels).mockRejectedValue(new Error('no labels'));
});

describe('useNetworkConfigs', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the fetched network configs', async () => {
    vi.mocked(fetchSchemaEntries).mockResolvedValue([entry('blue_dot'), entry('yellow_dot')]);
    const { result } = renderHook(() => useNetworkConfigs(), { wrapper });
    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.data?.map((n) => n.id)).toEqual(['blue_dot', 'yellow_dot']);
  });
});

describe('useResolvedNetwork', () => {
  beforeEach(() => vi.clearAllMocks());

  it('fetches the config then resolves it (identity when no $refs)', async () => {
    vi.mocked(fetchSchemaEntries).mockResolvedValue([entry('yellow_dot'), entry('blue_dot')]);
    const { result } = renderHook(() => useResolvedNetwork('blue_dot'), { wrapper });
    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.data?.id).toBe('blue_dot');
    expect(fetchSchemaEntries).toHaveBeenCalledTimes(1);
  });

  it('is disabled for a null networkId (no fetch)', () => {
    renderHook(() => useResolvedNetwork(null), { wrapper });
    expect(fetchSchemaEntries).not.toHaveBeenCalled();
  });
});

describe('network labels (signals-dpg#809)', () => {
  const withDomain = (id: string): CachedSchemaEntry => ({
    ...entry(id),
    schema: { ...cfg(id), domains: [{ id: 'seeker', description: 'People looking for jobs.' }] } as unknown as DotNetworkSchema,
  });
  const labelsIn = (locale: string, text: string) => ({ network_id: 'blue_dot', locale, labels: { domains: { seeker: { description: text } } } });

  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en');
    vi.mocked(fetchSchemaEntries).mockResolvedValue([withDomain('blue_dot')]);
  });

  it('returns the config in the current language, and English until labels arrive', async () => {
    vi.mocked(fetchNetworkLabels).mockResolvedValue(labelsIn('hi', 'नौकरी ढूँढ रहे लोग।'));
    await i18n.changeLanguage('hi');
    const { result } = renderHook(() => useNetworkConfig('blue_dot'), { wrapper });
    await waitFor(() => expect(result.current.data?.domains[0]?.description).toBe('नौकरी ढूँढ रहे लोग।'));
    expect(fetchNetworkLabels).toHaveBeenCalledWith('blue_dot', 'hi');
    await i18n.changeLanguage('en');
  });

  it('fetches again in the new language when the user switches', async () => {
    vi.mocked(fetchNetworkLabels).mockImplementation(async (_id, locale) =>
      labelsIn(locale, locale === 'hi' ? 'हिंदी पाठ' : 'English text'),
    );
    const { result } = renderHook(() => useResolvedNetwork('blue_dot'), { wrapper });
    await waitFor(() => expect(result.current.data?.domains[0]?.description).toBe('English text'));
    await i18n.changeLanguage('hi');
    await waitFor(() => expect(result.current.data?.domains[0]?.description).toBe('हिंदी पाठ'));
    await i18n.changeLanguage('en');
  });

  it('keeps the English config when labels fail to load', async () => {
    const { result } = renderHook(() => useNetworkConfig('blue_dot'), { wrapper });
    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.data?.domains[0]?.description).toBe('People looking for jobs.');
  });
});

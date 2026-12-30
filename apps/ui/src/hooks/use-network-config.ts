import { useMemo } from 'react';
import { useQueries, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { currentLanguage } from '@/i18n';
import {
  fetchSchemaEntries,
  networkConfigIn,
  networkConfigsIn,
  type CachedSchemaEntry,
} from '@/lib/network-api';
import { resolveNetworkRefs } from '@/engine/schema/resolve-schema';
import { apiConfig } from '@/lib/api-config';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';
import { fetchNetworkLabels, localizeNetwork } from '@/lib/network-labels';
import type { LabelTree } from '@dpg/schemas/network_labels';

interface UseNetworkConfigResult {
  data: DotNetworkSchema | null;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  /** Re-runs the query, for a user-initiated retry. */
  refetch: () => void;
}

const CONFIG_STALE_TIME = 5 * 60 * 1000;

/** The deployment's schema entries, fetched once and shared by every config hook. */
export function fetchSharedSchemaEntries(queryClient: QueryClient): Promise<CachedSchemaEntry[]> {
  return queryClient.fetchQuery({
    queryKey: queryKeys.networkSchemas(),
    queryFn: fetchSchemaEntries,
    staleTime: CONFIG_STALE_TIME,
  });
}

/** Stable across renders, so `useQueries` returns the same array while nothing changed. */
function labelsOf(results: { data?: { labels: LabelTree } }[]): (LabelTree | null)[] {
  return results.map((r) => r.data?.labels ?? null);
}

/** The app's current language, as the labels endpoint expects it. */
function useLocale(): string {
  // Subscribes to language changes so the caller re-renders.
  useTranslation();
  return currentLanguage();
}

function labelsQuery(networkId: string, locale: string) {
  return {
    queryKey: queryKeys.networkLabels(networkId, locale, apiConfig.getUrl()),
    queryFn: () => fetchNetworkLabels(networkId, locale),
    staleTime: CONFIG_STALE_TIME,
    // Labels only improve the text; a failed fetch leaves the config in English.
    retry: 1,
  };
}

/** A network's labels in the current language (signals-dpg#809); `null` while loading or on failure, so English stays. */
export function useNetworkLabels(networkId: string | null) {
  const locale = useLocale();
  const { data } = useQuery({
    ...labelsQuery(networkId ?? '', locale),
    enabled: !!networkId,
  });
  return data?.labels ?? null;
}

/** One network's config in the current language (config tier, 5 minutes). */
export function useNetworkConfig(networkId: string | null): UseNetworkConfigResult {
  const raw = useRawNetworkConfig(networkId);
  const labels = useNetworkLabels(networkId);
  const data = useMemo(() => (raw.data ? localizeNetwork(raw.data, labels) : null), [raw.data, labels]);
  return { ...raw, data };
}

/** One network's config as served, untranslated, read from the shared schema entries. */
function useRawNetworkConfig(networkId: string | null): UseNetworkConfigResult {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: networkId ? queryKeys.networkConfig(networkId) : ['network-config', null],
    queryFn: async () => {
      if (!networkId) return null;
      return networkConfigIn(await fetchSharedSchemaEntries(queryClient), networkId);
    },
    enabled: !!networkId,
    staleTime: CONFIG_STALE_TIME,
  });

  return {
    data: data ?? null,
    isLoading,
    isError,
    error: error ?? null,
    refetch: () => {
      void refetch();
    },
  };
}

interface UseNetworkConfigsResult {
  data: DotNetworkSchema[] | null;
  isLoading: boolean;
  isError: boolean;
}

/** Fetches the list of network configs this deployment serves (config tier). */
export function useNetworkConfigs(): UseNetworkConfigsResult {
  const locale = useLocale();
  const { data, isLoading, isError } = useQuery({
    queryKey: queryKeys.networkSchemas(),
    queryFn: fetchSchemaEntries,
    staleTime: CONFIG_STALE_TIME,
    select: networkConfigsIn,
  });
  const labels = useQueries({
    queries: (data ?? []).map((network) => labelsQuery(network.id, locale)),
    combine: labelsOf,
  });
  const localized = useMemo(
    () => data?.map((network, i) => localizeNetwork(network, labels[i])) ?? null,
    [data, labels],
  );
  return { data: localized, isLoading, isError };
}

interface UseResolvedNetworkResult {
  data: DotNetworkSchema | null;
  isLoading: boolean;
  isError: boolean;
}

/**
 * Fetches a network config and resolves its `$ref`s. The raw config shares
 * `useNetworkConfig`'s cache; the resolved one is keyed by API base URL too.
 */
export function useResolvedNetwork(networkId: string | null): UseResolvedNetworkResult {
  // Resolve the untranslated config: the resolved cache key has no language.
  const {
    data: rawConfig,
    isLoading: rawLoading,
    isError: rawError,
  } = useRawNetworkConfig(networkId);
  const labels = useNetworkLabels(networkId);
  const apiBaseUrl = apiConfig.getUrl();

  const { data, isLoading, isError } = useQuery({
    queryKey:
      networkId != null
        ? queryKeys.resolvedNetwork(networkId, apiBaseUrl)
        : ['resolved-network', null, apiBaseUrl],
    queryFn: async () => {
      if (!rawConfig) return null;
      const resolved = await resolveNetworkRefs(rawConfig, { baseUrl: apiBaseUrl });
      return resolved as DotNetworkSchema;
    },
    enabled: !!rawConfig,
    staleTime: 5 * 60 * 1000,
  });

  const localized = useMemo(() => (data ? localizeNetwork(data, labels) : null), [data, labels]);

  return {
    data: localized,
    // Loading while the raw config loads, or while resolution runs after it.
    isLoading: rawLoading || (!!rawConfig && isLoading),
    isError: rawError || isError,
  };
}

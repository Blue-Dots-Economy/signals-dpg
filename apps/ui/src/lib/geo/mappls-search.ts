import type { AxiosInstance } from 'axios';
import { createApiClient } from '@/lib/api-client';
import { loadMapplsSearchPlugin, type MapplsPluginPlace } from '@/lib/mappls-sdk';
import { GeoConfigError } from './geo-config-error';
import type { GeoProvider, GeoSuggestion, LatLng } from './types';

/** How long a plugin search may take before it counts as no suggestions. */
const PLUGIN_SEARCH_TIMEOUT_MS = 8000;

interface ErrorLike {
  response?: { status?: number; data?: { error?: unknown } };
}

/** Pure: Mappls plugin results → suggestions with an eLoc `ref` and no point. */
export function toMapplsSuggestions(result: unknown): GeoSuggestion[] {
  if (!Array.isArray(result)) return [];
  return (result as MapplsPluginPlace[]).flatMap((p) => {
    const name = p.placeName?.trim();
    if (!name || !p.eLoc) return [];
    const address = p.placeAddress?.trim();
    return [{ label: address ? `${name}, ${address}` : name, ref: p.eLoc }];
  });
}

/** Runs one plugin search; resolves `[]` on error, timeout or abort. */
async function pluginSearch(apiKey: string, query: string, signal?: AbortSignal): Promise<GeoSuggestion[]> {
  const sdk = await loadMapplsSearchPlugin(apiKey);
  const Search = sdk.search;
  if (!Search) return [];
  return new Promise<GeoSuggestion[]>((resolve) => {
    const finish = (value: GeoSuggestion[]) => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish([]);
    const timer = window.setTimeout(() => finish([]), PLUGIN_SEARCH_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    new Search(query, { region: 'IND' }, (result) => {
      if (!signal?.aborted) finish(toMapplsSuggestions(result));
    });
  });
}

/**
 * Mappls place search. Suggestions come from the official Mappls search
 * plugin with the browser (web app) key; they carry an eLoc `ref` but no
 * point. The point of a picked place comes from `/api/v1/geo/place`, because
 * Mappls gives coordinates only to the server (cloud app) key.
 */
export function createMapplsPlaceSearch(apiKey: string, client: AxiosInstance = createApiClient()): GeoProvider {
  return {
    async suggest(query: string, signal?: AbortSignal): Promise<GeoSuggestion[]> {
      const q = query.trim();
      if (!q || signal?.aborted) return [];
      try {
        return await pluginSearch(apiKey, q, signal);
      } catch (err) {
        console.error('Mappls search plugin unavailable:', err);
        return [];
      }
    },
    async resolve(suggestion: GeoSuggestion, signal?: AbortSignal): Promise<LatLng | null> {
      if (!suggestion.ref) return null;
      try {
        const res = await client.get<LatLng>('/api/v1/geo/place', { params: { ref: suggestion.ref }, signal });
        const { lat, lng } = res.data;
        return typeof lat === 'number' && typeof lng === 'number' ? { lat, lng } : null;
      } catch (err) {
        const { response } = (err ?? {}) as ErrorLike;
        if (response?.status === 503 && response.data?.error === 'GEO_CONFIG_ERROR') {
          throw new GeoConfigError('Mappls place details returned no coordinates');
        }
        return null;
      }
    },
  };
}

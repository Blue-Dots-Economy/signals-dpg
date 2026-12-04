import type { AxiosInstance } from 'axios';
import { createApiClient } from '@/lib/api-client';
import { GeoConfigError } from './geo-config-error';
import type { GeoProvider, GeoSuggestion, LatLng } from './types';

interface SuggestResponse {
  suggestions?: Array<{ label?: unknown; ref?: unknown }>;
}

interface ErrorLike {
  response?: { status?: number; data?: { error?: unknown } };
}

/**
 * Mappls place search through the API proxy (`/api/v1/geo/suggest` and
 * `/api/v1/geo/place`): Mappls autosuggest allows no browser calls and its
 * key stays on the server. Suggestions carry an eLoc `ref` but no point.
 */
export function createMapplsPlaceSearch(client: AxiosInstance = createApiClient()): GeoProvider {
  return {
    async suggest(query: string, signal?: AbortSignal): Promise<GeoSuggestion[]> {
      const q = query.trim();
      if (!q) return [];
      try {
        const res = await client.get<SuggestResponse>('/api/v1/geo/suggest', { params: { q }, signal });
        return (res.data.suggestions ?? []).flatMap((s) =>
          typeof s.label === 'string' && typeof s.ref === 'string' ? [{ label: s.label, ref: s.ref }] : [],
        );
      } catch {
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

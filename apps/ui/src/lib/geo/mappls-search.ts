import { loadMapplsSearchPlugin, type MapplsPinDetails, type MapplsPluginPlace } from '@/lib/mappls-sdk';
import { GeoConfigError } from './geo-config-error';
import type { GeoProvider, GeoSuggestion, LatLng } from './types';

/** How long a plugin search or pin lookup may take before it counts as no answer. */
const PLUGIN_TIMEOUT_MS = 8000;

/** ISO 3166-1 alpha-2 → the alpha-3 region code the Mappls plugin expects. */
const MAPPLS_REGIONS: Record<string, string> = { IN: 'IND' };

/** Pure: the Mappls search region for `VITE_GEO_COUNTRY`; India when unset or unmapped, as Mappls covers India only. */
export function mapplsRegion(country?: string): string {
  return (country && MAPPLS_REGIONS[country]) || MAPPLS_REGIONS.IN;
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

const toNumber = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

/**
 * Pure: a `getPinDetails` answer → point, or null for an unknown eLoc.
 *
 * @throws {GeoConfigError} A known eLoc without coordinates: the web key lacks the coordinates add-on.
 */
export function toPinPoint(details: unknown): LatLng | null {
  const data = (details as MapplsPinDetails | null | undefined)?.data;
  if (!data?.eloc) return null;
  const lat = toNumber(data.latitude);
  const lng = toNumber(data.longitude);
  if (lat === undefined || lng === undefined) {
    throw new GeoConfigError('Mappls pin details returned no coordinates');
  }
  return { lat, lng };
}

/** Runs one plugin call; resolves `fallback` on timeout or abort. */
function callPlugin<T>(start: (done: (value: T) => void) => void, fallback: T, signal?: AbortSignal): Promise<T> {
  // Aborted while the plugin was loading: the abort event has already fired.
  if (signal?.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    const finish = (value: T) => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(fallback);
    const timer = window.setTimeout(() => finish(fallback), PLUGIN_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    start((value) => {
      if (!signal?.aborted) finish(value);
    });
  });
}

/** Runs one plugin search; resolves `[]` on timeout or abort. */
async function pluginSearch(apiKey: string, region: string, query: string, signal?: AbortSignal): Promise<GeoSuggestion[]> {
  const { search } = await loadMapplsSearchPlugin(apiKey);
  if (!search) return [];
  return callPlugin<GeoSuggestion[]>((done) => search(query, { region }, (result) => done(toMapplsSuggestions(result))), [], signal);
}

/** Looks up the answer for one eLoc; resolves `null` on timeout or abort. */
async function pluginPinDetails(apiKey: string, eLoc: string, signal?: AbortSignal): Promise<unknown> {
  const { getPinDetails } = await loadMapplsSearchPlugin(apiKey);
  if (!getPinDetails) return null;
  return callPlugin<unknown>((done) => getPinDetails({ pin: eLoc }, done), null, signal);
}

/**
 * Mappls place search: suggestions from the search plugin and a picked place's
 * point from `getPinDetails`, both in the browser with the web key.
 */
export function createMapplsPlaceSearch(apiKey: string, country?: string): GeoProvider {
  const region = mapplsRegion(country);
  return {
    async suggest(query: string, signal?: AbortSignal): Promise<GeoSuggestion[]> {
      const q = query.trim();
      if (!q || signal?.aborted) return [];
      try {
        return await pluginSearch(apiKey, region, q, signal);
      } catch (err) {
        console.error('Mappls search plugin unavailable:', err);
        return [];
      }
    },
    async resolve(suggestion: GeoSuggestion, signal?: AbortSignal): Promise<LatLng | null> {
      if (!suggestion.ref || signal?.aborted) return null;
      let details: unknown;
      try {
        details = await pluginPinDetails(apiKey, suggestion.ref, signal);
      } catch (err) {
        console.error('Mappls pin details unavailable:', err);
        return null;
      }
      return toPinPoint(details);
    },
  };
}

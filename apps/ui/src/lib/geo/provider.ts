import { getRuntimeEnv } from '@/lib/runtime-env';
import { activeMapProviderName } from '@/lib/map-provider-name';
import type { GeoProvider } from './types';
import { createPhotonProvider } from './photon';
import { createGooglePlacesProvider } from './google-places';
import { looksLikePIIMask } from './pii-mask';
import { withGeoCache } from './geo-cache';

let cached: GeoProvider | null = null;

/**
 * `VITE_GEO_COUNTRY` as upper-case ISO 3166-1 alpha-2, or undefined (no
 * restriction) when unset, blank or not a two-letter code.
 */
export function normalizeCountry(raw: string | undefined): string | undefined {
  const v = raw?.trim().toUpperCase();
  return v && /^[A-Z]{2}$/.test(v) ? v : undefined;
}

/**
 * Wraps a GeoProvider so queries that look like API-masked PII ("***",
 * "+91-XX-XXXX-X123") return no suggestions without calling it. `resolve` is
 * passed through.
 */
export function withPiiMask(base: GeoProvider): GeoProvider {
  const masked: GeoProvider = {
    suggest: (query, signal) =>
      looksLikePIIMask(query) ? Promise.resolve([]) : base.suggest(query, signal),
  };
  if (base.resolve) masked.resolve = base.resolve.bind(base);
  return masked;
}

/** Returns no suggestions, for a deployment whose place search is not configured. */
const NO_PLACE_SEARCH: GeoProvider = { suggest: () => Promise.resolve([]) };

/**
 * Place search for the provider `name`. Unknown names, and Google without a
 * key, get no search rather than another provider's places next to this map.
 */
function placeSearchFor(name: string, country: string | undefined): GeoProvider {
  switch (name) {
    case 'leaflet': {
      const photonUrl = getRuntimeEnv('VITE_PHOTON_URL') as string | undefined;
      return createPhotonProvider(photonUrl || undefined, country);
    }
    case 'google-maps': {
      const apiKey = getRuntimeEnv('VITE_GOOGLE_MAPS_API_KEY');
      if (apiKey) return createGooglePlacesProvider(apiKey, country);
      console.error('Place search is off: VITE_MAP_PROVIDER is google-maps but VITE_GOOGLE_MAPS_API_KEY is unset');
      return NO_PLACE_SEARCH;
    }
    default:
      console.error(`Place search is off: unknown VITE_MAP_PROVIDER "${name}"`);
      return NO_PLACE_SEARCH;
  }
}

/**
 * Place search for the deployment's map provider (`VITE_MAP_PROVIDER`),
 * session-cached and skipping masked-PII queries for every caller.
 */
export function getGeoProvider(): GeoProvider {
  if (cached) return cached;
  const country = normalizeCountry(getRuntimeEnv('VITE_GEO_COUNTRY') as string | undefined);
  cached = withPiiMask(withGeoCache(placeSearchFor(activeMapProviderName(), country)));
  return cached;
}

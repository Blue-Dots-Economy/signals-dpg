import { getRuntimeEnv } from '@/lib/runtime-env';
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

/**
 * Active geo provider: Google Places when a maps key is configured, else the
 * key-less Photon fallback, skipping masked-PII queries for every caller.
 */
export function getGeoProvider(): GeoProvider {
  if (cached) return cached;
  const apiKey = getRuntimeEnv('VITE_GOOGLE_MAPS_API_KEY');
  const photonUrl = getRuntimeEnv('VITE_PHOTON_URL') as string | undefined;
  const country = normalizeCountry(getRuntimeEnv('VITE_GEO_COUNTRY') as string | undefined);
  cached = withPiiMask(
    withGeoCache(
      apiKey
        ? createGooglePlacesProvider(apiKey, country)
        : createPhotonProvider(photonUrl || undefined, country),
    ),
  );
  return cached;
}

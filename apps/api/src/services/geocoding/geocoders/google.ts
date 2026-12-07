import type { Coordinates, PlacePrecision, ResolvedPlace } from '../geo_resolver';
import { requestInit, requireApiKey, type GeocoderDef } from './types';

/** Pure: first Google geocode result -> coords. Exported for testing. */
export function parseGoogleGeocode(json: unknown): Coordinates | null {
  const data = json as {
    status?: string;
    results?: Array<{ geometry?: { location?: { lat: number; lng: number } } }>;
  };
  if (data?.status !== 'OK') return null;
  const loc = data.results?.[0]?.geometry?.location;
  if (loc && typeof loc.lat === 'number' && typeof loc.lng === 'number') {
    return { lat: loc.lat, lng: loc.lng };
  }
  return null;
}

interface GoogleGeocodeResult {
  formatted_address?: string;
  geometry?: { location?: { lat: number; lng: number } };
  types?: string[];
  address_components?: Array<{ short_name?: string; types?: string[] }>;
}

/**
 * Result types too coarse to stand in for a participant's address. With
 * `components=country:XX`, Google answers an unknown place with the country or
 * state centroid instead of ZERO_RESULTS, so a result that is only one of
 * these types is treated as not found.
 */
const COARSE_GOOGLE_TYPES = new Set(['country', 'administrative_area_level_1', 'political']);

function isCoarseGoogleResult(r: GoogleGeocodeResult): boolean {
  const types = r.types ?? [];
  return types.length > 0 && types.every((t) => COARSE_GOOGLE_TYPES.has(t));
}

function googleResultCountry(r: GoogleGeocodeResult): string | undefined {
  return r.address_components
    ?.find((c) => c.types?.includes('country'))
    ?.short_name?.toUpperCase();
}

/**
 * Pure: the first usable Google result → coords. Exported for testing.
 *
 * With no `country` this is `parseGoogleGeocode`. With a country it is the
 * first result inside that country and finer than state level, backing up the
 * request's `components` filter.
 */
export function pickGoogleResult(json: unknown, country?: string): Coordinates | null {
  if (!country) return parseGoogleGeocode(json);
  const data = json as { status?: string; results?: GoogleGeocodeResult[] };
  if (data?.status !== 'OK') return null;
  for (const r of data.results ?? []) {
    if (googleResultCountry(r) !== country || isCoarseGoogleResult(r)) continue;
    const loc = r.geometry?.location;
    if (loc && typeof loc.lat === 'number' && typeof loc.lng === 'number') {
      return { lat: loc.lat, lng: loc.lng };
    }
  }
  return null;
}

/**
 * Pure: the Geocoding API request URL. Exported for testing. Uses `components`
 * because it restricts results to the country; `region` only biases them.
 */
export function buildGoogleGeocodeUrl(query: string, apiKey: string, country?: string): URL {
  const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
  url.searchParams.set('address', query);
  url.searchParams.set('key', apiKey);
  if (country) url.searchParams.set('components', `country:${country}`);
  return url;
}

async function resolveWithGoogle(
  query: string,
  apiKey: string,
  country?: string,
  timeoutMs?: number,
): Promise<ResolvedPlace | null> {
  const res = await fetch(buildGoogleGeocodeUrl(query, apiKey, country), requestInit(timeoutMs));
  if (!res.ok) throw new Error(`google geocode http ${res.status}`);
  const json = await res.json();
  const status = (json as { status?: string })?.status;
  if (status === 'ZERO_RESULTS') return null; // definitive not-found → cacheable
  if (status !== 'OK') throw new Error(`google geocode status ${status ?? 'unknown'}`); // transient → do not cache
  // Every result foreign or too coarse is a definitive not-found too → cacheable.
  return pickGooglePlace(json, country);
}

/** Pure: how precisely a Google result's types pin a place. */
export function googlePrecision(types: string[]): PlacePrecision {
  if (types.includes('postal_code')) return 'postal_code';
  if (types.includes('locality')) return 'city';
  if (types.includes('administrative_area_level_2') || types.includes('administrative_area_level_3')) {
    return 'district';
  }
  return 'locality';
}

/**
 * Pure: the result `pickGoogleResult` would choose, with label and precision.
 * Without a country only the first result counts, as in `parseGoogleGeocode`.
 */
export function pickGooglePlace(json: unknown, country?: string): ResolvedPlace | null {
  const data = json as { status?: string; results?: GoogleGeocodeResult[] };
  const candidates = country ? (data?.results ?? []) : (data?.results ?? []).slice(0, 1);
  for (const r of candidates) {
    const point = pickGoogleResult({ status: data?.status, results: [r] }, country);
    if (!point) continue;
    return {
      point,
      label: r.formatted_address?.trim() ?? '',
      precision: googlePrecision(r.types ?? []),
    };
  }
  return null;
}

/** Google Geocoding API. */
export const googleGeocoder: GeocoderDef = {
  name: 'google-maps',
  settingsError: requireApiKey,
  create: (settings) => ({
    name: 'google-maps',
    geocode: (query, opts) => resolveWithGoogle(query, settings.apiKey ?? '', opts.country, opts.timeoutMs),
  }),
};

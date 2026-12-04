import type { Coordinates, PlacePrecision, ResolvedPlace } from './geo_resolver';
import { GeoConfigError } from './geo_errors';

const GEOCODE_URL = 'https://search.mappls.com/search/address/geocode';
const AUTOSUGGEST_URL = 'https://search.mappls.com/search/places/autosuggest/json';
const PLACE_DETAILS_URL = 'https://place.mappls.com/O2O/entity/place-details';

/** Levels too coarse to stand in for an address, as for Photon and Google. */
const COARSE_MAPPLS_LEVELS = new Set(['state', 'country']);

const PRECISION_BY_LEVEL: Record<string, PlacePrecision> = {
  pincode: 'postal_code',
  city: 'city',
  district: 'district',
};

interface MapplsGeocodeResult {
  formattedAddress?: string;
  latitude?: number | string;
  longitude?: number | string;
  geocodeLevel?: string;
}

/** A browser place-search suggestion; `ref` is the Mappls eLoc. */
export interface MapplsSuggestion {
  label: string;
  ref: string;
}

const toNumber = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

const requestInit = (timeoutMs?: number): RequestInit | undefined =>
  timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : undefined;

/** An unusable key is a configuration error, not a transient failure. */
async function assertKeyAccepted(res: Response, api: string): Promise<void> {
  if (res.status === 401 || res.status === 403) {
    throw new GeoConfigError(`mappls ${api}: key refused (http ${res.status})`);
  }
  if (res.status === 400) {
    const body = (await res.clone().json().catch(() => null)) as { error?: string } | null;
    if (/token/i.test(body?.error ?? '')) {
      throw new GeoConfigError(`mappls ${api}: key refused (${body?.error})`);
    }
  }
}

/** Pure: the Mappls precision for a geocode level. */
export function mapplsPrecision(level: string | undefined): PlacePrecision {
  return (level && PRECISION_BY_LEVEL[level]) || 'locality';
}

/**
 * Pure: a Mappls geocode response → place, or null for a not-found (no match,
 * or too coarse).
 *
 * @throws {GeoConfigError} A match without coordinates: the key lacks the
 *   coordinates add-on.
 */
export function pickMapplsPlace(json: unknown, query: string): ResolvedPlace | null {
  const raw = (json as { copResults?: MapplsGeocodeResult | MapplsGeocodeResult[] })?.copResults;
  const r = Array.isArray(raw) ? raw[0] : raw;
  if (!r) return null;
  if (r.geocodeLevel && COARSE_MAPPLS_LEVELS.has(r.geocodeLevel)) return null;
  const lat = toNumber(r.latitude);
  const lng = toNumber(r.longitude);
  if (lat === undefined || lng === undefined) {
    throw new GeoConfigError('mappls geocode returned no coordinates');
  }
  return {
    point: { lat, lng },
    label: r.formattedAddress?.trim() || query.trim(),
    precision: mapplsPrecision(r.geocodeLevel),
  };
}

/**
 * Geocodes an address with Mappls. Null for a not-found; throws on transient
 * errors.
 *
 * @throws {GeoConfigError} The key is refused or returns no coordinates.
 */
export async function resolveWithMappls(
  query: string,
  apiKey: string,
  timeoutMs?: number,
): Promise<ResolvedPlace | null> {
  const url = new URL(GEOCODE_URL);
  url.searchParams.set('address', query);
  url.searchParams.set('access_token', apiKey);
  const res = await fetch(url, requestInit(timeoutMs));
  await assertKeyAccepted(res, 'geocode');
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`mappls geocode http ${res.status}`);
  return pickMapplsPlace(await res.json(), query);
}

/** Pure: a Mappls autosuggest response → suggestions. */
export function parseMapplsSuggestions(json: unknown): MapplsSuggestion[] {
  const list =
    (json as {
      suggestedLocations?: Array<{ placeName?: string; placeAddress?: string; eLoc?: string }>;
    })?.suggestedLocations ?? [];
  return list.flatMap((s) => {
    const name = s.placeName?.trim();
    if (!s.eLoc || !name) return [];
    const address = s.placeAddress?.trim();
    return [{ label: address ? `${name}, ${address}` : name, ref: s.eLoc }];
  });
}

/**
 * Place suggestions for what the user typed. Throws on transient errors.
 *
 * @throws {GeoConfigError} The key is refused.
 */
export async function suggestWithMappls(
  query: string,
  apiKey: string,
  timeoutMs?: number,
): Promise<MapplsSuggestion[]> {
  const url = new URL(AUTOSUGGEST_URL);
  url.searchParams.set('query', query);
  url.searchParams.set('access_token', apiKey);
  const res = await fetch(url, requestInit(timeoutMs));
  await assertKeyAccepted(res, 'autosuggest');
  if (res.status === 204) return [];
  if (!res.ok) throw new Error(`mappls autosuggest http ${res.status}`);
  return parseMapplsSuggestions(await res.json());
}

/**
 * Pure: a Mappls place-details response → point.
 *
 * @throws {GeoConfigError} The place has no coordinates: the key lacks the
 *   coordinates add-on.
 */
export function parseMapplsPlaceDetails(json: unknown): Coordinates {
  const d = json as { latitude?: unknown; longitude?: unknown };
  const lat = toNumber(d?.latitude);
  const lng = toNumber(d?.longitude);
  if (lat === undefined || lng === undefined) {
    throw new GeoConfigError('mappls place details returned no coordinates');
  }
  return { lat, lng };
}

/**
 * The point of a picked suggestion, or null when the eLoc is unknown. Throws on
 * transient errors.
 *
 * @throws {GeoConfigError} The key is refused or returns no coordinates.
 */
export async function placeWithMappls(
  ref: string,
  apiKey: string,
  timeoutMs?: number,
): Promise<Coordinates | null> {
  const url = new URL(`${PLACE_DETAILS_URL}/${encodeURIComponent(ref)}`);
  url.searchParams.set('access_token', apiKey);
  const res = await fetch(url, requestInit(timeoutMs));
  await assertKeyAccepted(res, 'place details');
  if (res.status === 204 || res.status === 400 || res.status === 404) return null;
  if (!res.ok) throw new Error(`mappls place details http ${res.status}`);
  return parseMapplsPlaceDetails(await res.json());
}

import type { Coordinates, PlacePrecision, ResolvedPlace } from '../geo_resolver';
import { GeoConfigError, GeoQuotaError } from '../geo_errors';
import { requestInit, requireApiKey, type GeocoderDef } from './types';

const GEOCODE_URL = 'https://search.mappls.com/search/address/geocode';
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

const toNumber = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

/** Releases the connection of a response whose body is not read. */
async function discardBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}

/**
 * A refused key (401) is a configuration error; a 403 is Mappls' hourly/daily
 * transaction limit. Neither is a transient failure.
 */
async function assertKeyAccepted(res: Response, api: string): Promise<void> {
  if (res.status === 401) {
    await discardBody(res);
    throw new GeoConfigError(`mappls ${api}: key refused (http 401)`);
  }
  if (res.status === 403) {
    await discardBody(res);
    throw new GeoQuotaError(`mappls ${api}: hourly/daily transaction limit reached (http 403)`);
  }
  if (res.status === 400) {
    const body = (await res.clone().json().catch(() => null)) as { error?: string } | null;
    if (/token/i.test(body?.error ?? '')) {
      await discardBody(res);
      throw new GeoConfigError(`mappls ${api}: key refused (${body?.error})`);
    }
  }
}

/** Whether a 400 from place details says the eLoc itself is unknown or invalid. */
async function isUnknownEloc(res: Response): Promise<boolean> {
  const body = (await res.clone().json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
  const text = [body?.error, body?.message].filter((v) => typeof v === 'string').join(' ');
  return /eloc|place/i.test(text) && /invalid|unknown|not\s*found/i.test(text);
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
  if (res.status === 204 || !res.ok) {
    await discardBody(res);
    if (res.status === 204) return null;
    throw new Error(`mappls geocode http ${res.status}`);
  }
  return pickMapplsPlace(await res.json(), query);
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
 * transient errors, including a 400 that does not name the eLoc as invalid.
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
  if (res.status === 204 || !res.ok) {
    const unknown = res.status === 400 && (await isUnknownEloc(res));
    await discardBody(res);
    if (res.status === 204 || res.status === 404 || unknown) return null;
    throw new Error(`mappls place details http ${res.status}`);
  }
  return parseMapplsPlaceDetails(await res.json());
}

/**
 * Mappls (MapmyIndia) geocoder. A key without the coordinates add-on fails at
 * lookup time as `GeoConfigError`.
 */
export const mapplsGeocoder: GeocoderDef = {
  name: 'mappls',
  settingsError: (settings) =>
    requireApiKey(settings) ??
    (settings.country && settings.country !== 'IN'
      ? `MAP_PROVIDER=mappls covers India only; GEOCODING_COUNTRY=${settings.country} must be IN or unset.`
      : null),
  create: (settings) => ({
    name: 'mappls',
    geocode: (query, opts) => resolveWithMappls(query, settings.apiKey ?? '', opts.timeoutMs),
  }),
};

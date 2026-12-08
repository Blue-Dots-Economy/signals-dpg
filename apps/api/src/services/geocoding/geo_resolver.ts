import { buildPlaceCacheKey, getCachedPlace } from './geo_cache';
import { incrWithinWindow } from '@/utils/rate_window';
import { GeoConfigError, GeoQuotaError, describeGeoError, type GeoErrorCause } from './geo_errors';
import { geocodingConfig } from '@/config';
import type { Geocoder } from './geocoders/types';
import { geocoderNamed } from './geocoders';

export type { Geocoder } from './geocoders/types';
export {
  parsePhotonFeatures,
  pickPhotonFeature,
  buildPhotonUrl,
  photonPrecision,
  pickPhotonPlace,
} from './geocoders/photon';
export {
  parseGoogleGeocode,
  pickGoogleResult,
  buildGoogleGeocodeUrl,
  googlePrecision,
  pickGooglePlace,
} from './geocoders/google';

export interface Coordinates {
  lat: number;
  lng: number;
}

export type PlaceResolution =
  | { kind: 'found'; place: ResolvedPlace }
  | { kind: 'not_found' }
  | {
      kind: 'unavailable';
      reason: 'provider_error' | 'timeout' | 'spend_cap' | 'config_error' | 'quota';
      /** The provider error behind the outcome; unset for `spend_cap`. */
      cause?: GeoErrorCause;
    };

/** Which caller's daily budget a live provider call counts against. */
export type SpendBucket = 'resolve' | 'create' | 'place';

export interface ResolvePlaceOptions {
  /** Per provider call. Unset means no timeout (item-creation behaviour). */
  timeoutMs?: number;
  /** Total tries per live lookup; defaults to `geocodingConfig.retry_attempts`. */
  retryAttempts?: number;
  /** When set, live provider calls through this caller are capped per UTC day. */
  dailyCap?: number;
  /** The counter `dailyCap` applies to; defaults to `resolve`. */
  spendBucket?: SpendBucket;
}

/** A caller's daily provider budget is spent. */
export class SpendCapError extends Error {}

/**
 * Counts one live provider call against today's (UTC) budget for `bucket`.
 * Each caller has its own counter, so one cannot use up another's budget.
 *
 * @throws {SpendCapError} The bucket's budget for today is spent.
 */
export async function assertWithinDailyCap(cap: number, bucket: SpendBucket): Promise<void> {
  let count: number;
  try {
    const day = new Date().toISOString().slice(0, 10);
    count = await incrWithinWindow(`geo:spend:${bucket}:${day}`, 86400);
  } catch {
    // The cap is cost control, not authz: a counter outage must not block lookups.
    return;
  }
  if (count > cap) throw new SpendCapError('geocode daily cap reached');
}

/** The geocoder for the deployment's `MAP_PROVIDER`, checked at startup. */
export function getGeocoder(): Geocoder {
  const def = geocoderNamed(geocodingConfig.provider);
  if (!def) throw new GeoConfigError(`unknown MAP_PROVIDER "${geocodingConfig.provider}"`);
  return def.create({
    provider: geocodingConfig.provider,
    apiKey: geocodingConfig.api_key,
    photonUrl: geocodingConfig.photon_url,
    warnings: [],
  });
}

/** Dispatch to the configured provider. Returns null only on a definitive
 *  not-found; throws on transient/HTTP/network errors so the cache layer does
 *  not persist a negative for a temporary failure. */
async function resolveFromProvider(
  geocoder: Geocoder,
  q: string,
  opts: ResolvePlaceOptions,
): Promise<ResolvedPlace | null> {
  if (opts.dailyCap !== undefined) {
    await assertWithinDailyCap(opts.dailyCap, opts.spendBucket ?? 'resolve');
  }
  return geocoder.geocode(q, { country: geocodingConfig.country, timeoutMs: opts.timeoutMs });
}

const delay = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

/**
 * Retries a provider resolve only when it throws, i.e. on transient failures
 * such as a bulk upload's 429 burst; a definitive not-found (null) is never
 * re-sent, nor is a spent daily budget.
 *
 * Best-effort only: an item whose geocode fails every attempt is created
 * without coordinates and stays off the map until it is re-saved. Retries land
 * in the same rate-limit window, so a sustained 429 can still cause this.
 */
async function resolveFromProviderWithRetry(
  geocoder: Geocoder,
  q: string,
  opts: ResolvePlaceOptions,
): Promise<ResolvedPlace | null> {
  const attempts = Math.max(1, opts.retryAttempts ?? geocodingConfig.retry_attempts);
  const attempt = async (n: number): Promise<ResolvedPlace | null> => {
    try {
      return await resolveFromProvider(geocoder, q, opts);
    } catch (err) {
      if (err instanceof SpendCapError || err instanceof GeoConfigError || err instanceof GeoQuotaError || n >= attempts) {
        throw err;
      }
      await delay(geocodingConfig.retry_backoff_ms);
      return attempt(n + 1);
    }
  };
  return attempt(1);
}

/** The live lookup (budget check and provider call), run on a cache miss. */
async function lookupLive(
  geocoder: Geocoder,
  q: string,
  opts: ResolvePlaceOptions,
): Promise<PlaceResolution> {
  try {
    const place = await resolveFromProviderWithRetry(geocoder, q, opts);
    if (!place) return { kind: 'not_found' };
    return { kind: 'found', place: { ...place, label: place.label || q } };
  } catch (err) {
    if (err instanceof SpendCapError) return { kind: 'unavailable', reason: 'spend_cap' };
    const cause = describeGeoError(err);
    if (err instanceof GeoConfigError) return { kind: 'unavailable', reason: 'config_error', cause };
    if (err instanceof GeoQuotaError) return { kind: 'unavailable', reason: 'quota', cause };
    if (err instanceof Error && err.name === 'TimeoutError') {
      return { kind: 'unavailable', reason: 'timeout', cause };
    }
    return { kind: 'unavailable', reason: 'provider_error', cause };
  }
}

const inFlight = new Map<string, Promise<PlaceResolution>>();

/**
 * Resolves an address string to a place, cached in Redis, with the
 * deployment's geocoder (`MAP_PROVIDER`). Never throws: a provider
 * failure is an `unavailable` outcome and is not cached. Concurrent misses for
 * the same query and options share one provider call.
 */
export async function resolvePlace(
  query: string,
  opts: ResolvePlaceOptions = {},
): Promise<PlaceResolution> {
  const q = query.trim();
  if (!q) return { kind: 'not_found' };
  // Options are part of the key: callers with different cap, timeout or retry
  // settings must not share one provider call and its outcome.
  const geocoder = getGeocoder();
  const key = `${buildPlaceCacheKey(q, geocoder.name, geocodingConfig.country)}|${opts.dailyCap ?? ''}|${opts.spendBucket ?? ''}|${opts.timeoutMs ?? ''}|${opts.retryAttempts ?? ''}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const pending = getCachedPlace(
    q,
    () => lookupLive(geocoder, q, opts),
    geocoder.name,
    geocodingConfig.country,
  ).finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  return pending;
}

/**
 * Resolves an address for item creation, counted against the `create` budget
 * (`GEO_CREATE_DAILY_CAP`, unset = no cap). Never throws.
 */
export function resolvePlaceForCreate(query: string): Promise<PlaceResolution> {
  const cap = geocodingConfig.create_daily_cap;
  return resolvePlace(query, cap === undefined ? {} : { dailyCap: cap, spendBucket: 'create' });
}

/**
 * Resolves a composite address string to coordinates. Returns null on any
 * failure; callers must treat geocoding as best-effort.
 */
export async function resolveCoordinates(query: string): Promise<Coordinates | null> {
  const result = await resolvePlaceForCreate(query);
  return result.kind === 'found' ? result.place.point : null;
}

export type PlacePrecision = 'postal_code' | 'locality' | 'city' | 'district';

export interface ResolvedPlace {
  point: Coordinates;
  label: string;
  precision: PlacePrecision;
}


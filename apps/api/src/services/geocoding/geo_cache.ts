import { redis } from '@api/db/secondary/redis';
import { geocodingConfig } from '@/config';
import type { Coordinates, PlaceResolution, ResolvedPlace } from './geo_resolver';

/**
 * Normalize a place query so case/spacing variants share one cache entry:
 * trim, lowercase, and collapse internal whitespace runs to a single space.
 */
export function normalizeGeoKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

// PII: entries are exact address→place pairs with no user or item link,
// kept in internal Redis only. Jitter for private fields is applied later, to
// the coordinate stored on the item. Design:
// docs/superpowers/specs/2026-07-07-pii-location-jitter-design.md.
/** Providers whose places keep the pre-Mappls key, so upgrading keeps their cache. */
const V2_KEY_PROVIDERS = new Set(['google-maps', 'leaflet']);

/**
 * Redis key for a resolved place: `geo:place:v2:<scope><normalized query>` for
 * google-maps and leaflet, `geo:place:v3:<provider>:<scope><normalized query>`
 * for other providers. `<scope>` is `<COUNTRY>:` when geocoding is restricted
 * to a country, so enabling the restriction does not serve foreign points
 * cached before it.
 */
export function buildPlaceCacheKey(query: string, provider: string, country?: string): string {
  const scope = country ? `${country}:` : '';
  const prefix = V2_KEY_PROVIDERS.has(provider) ? 'geo:place:v2:' : `geo:place:v3:${provider}:`;
  return `${prefix}${scope}${normalizeGeoKey(query)}`;
}

/**
 * Sentinel stored for a query that resolved to nothing, so unresolvable
 * strings are not re-sent to the paid provider every time. Distinct from a
 * Redis miss (absent key → `redis.get` returns `null`).
 */
const GEO_NEGATIVE_SENTINEL = '__no_result__';

/**
 * Best-effort Redis get-or-load-and-set around a place lookup. Caches found
 * places for the long TTL and not-found briefly; `unavailable` is never
 * cached, and a TTL of 0 turns that kind of caching off (no read, no write).
 * Any Redis error falls through to a live `loader()` call and never throws.
 */
export async function getCachedPlace(
  query: string,
  loader: () => Promise<PlaceResolution>,
  provider: string,
  country?: string,
): Promise<PlaceResolution> {
  const cacheKey = buildPlaceCacheKey(query, provider, country);
  const foundTtl = geocodingConfig.cache_ttl_seconds;
  const notFoundTtl = geocodingConfig.cache_negative_ttl_seconds;

  if (foundTtl > 0 || notFoundTtl > 0) {
    try {
      const cached = await redis.get(cacheKey);
      if (cached === GEO_NEGATIVE_SENTINEL) {
        if (notFoundTtl > 0) return { kind: 'not_found' };
      } else if (cached !== null && foundTtl > 0) {
        return { kind: 'found', place: JSON.parse(cached) as ResolvedPlace };
      }
    } catch {
      // Redis unavailable or an unreadable entry: fall through to a live resolve.
    }
  }

  const result = await loader();

  try {
    if (result.kind === 'not_found' && notFoundTtl > 0) {
      await redis.set(cacheKey, GEO_NEGATIVE_SENTINEL, 'EX', notFoundTtl);
    } else if (result.kind === 'found' && foundTtl > 0) {
      await redis.set(cacheKey, JSON.stringify(result.place), 'EX', foundTtl);
    }
  } catch {
    // Storing is best-effort; a write failure must not fail the resolve.
  }

  return result;
}

type CacheLog = { warn: (obj: unknown, msg: string) => void };

/** Redis key for the point of a provider place id: `geo:place-ref:v1:<provider>:<ref>`. */
export function buildPlaceRefCacheKey(provider: string, ref: string): string {
  return `geo:place-ref:v1:${provider}:${ref}`;
}

/**
 * The cached point of a provider place id: the point, null for a cached
 * not-found, or undefined on a miss. A TTL of 0 skips that kind of entry; a
 * Redis error is logged and read as a miss.
 */
export async function getCachedPlaceRef(
  provider: string,
  ref: string,
  log: CacheLog,
): Promise<Coordinates | null | undefined> {
  const foundTtl = geocodingConfig.cache_ttl_seconds;
  const notFoundTtl = geocodingConfig.cache_negative_ttl_seconds;
  if (foundTtl <= 0 && notFoundTtl <= 0) return undefined;
  try {
    const cached = await redis.get(buildPlaceRefCacheKey(provider, ref));
    if (cached === GEO_NEGATIVE_SENTINEL) return notFoundTtl > 0 ? null : undefined;
    if (cached !== null && foundTtl > 0) return JSON.parse(cached) as Coordinates;
  } catch (err) {
    log.warn({ err }, 'geo place cache read failed; looking up live');
  }
  return undefined;
}

/**
 * Stores the point of a provider place id, or a not-found marker for null,
 * with the matching TTL (0 stores nothing). A Redis error is logged, never
 * thrown.
 */
export async function setCachedPlaceRef(
  provider: string,
  ref: string,
  point: Coordinates | null,
  log: CacheLog,
): Promise<void> {
  const ttl = point ? geocodingConfig.cache_ttl_seconds : geocodingConfig.cache_negative_ttl_seconds;
  if (ttl <= 0) return;
  try {
    const value = point ? JSON.stringify(point) : GEO_NEGATIVE_SENTINEL;
    await redis.set(buildPlaceRefCacheKey(provider, ref), value, 'EX', ttl);
  } catch (err) {
    log.warn({ err }, 'geo place cache write failed');
  }
}

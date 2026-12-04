import { redis } from '@api/db/secondary/redis';
import { geocodingConfig } from '@/config';
import type { PlaceResolution, ResolvedPlace } from './geo_resolver';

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
/**
 * Redis key for a resolved place: `geo:place:v3:<provider>:<normalized query>`,
 * or `geo:place:v3:<provider>:<COUNTRY>:<normalized query>` when geocoding is
 * restricted to a country, so neither switching provider nor enabling the
 * restriction serves points cached before it.
 */
export function buildPlaceCacheKey(query: string, provider: string, country?: string): string {
  const scope = country ? `${country}:` : '';
  return `geo:place:v3:${provider}:${scope}${normalizeGeoKey(query)}`;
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

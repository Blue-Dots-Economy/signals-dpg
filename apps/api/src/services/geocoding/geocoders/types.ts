import type { GeocoderSettings } from '@dpg/config';
import type { ResolvedPlace } from '../geo_resolver';

/** Server-side geocoding for one map provider. */
export interface Geocoder {
  /** The `MAP_PROVIDER` value; also part of the cache key. */
  name: string;
  /**
   * A place, or null for a definitive not-found (cached). Throws on transient
   * errors (HTTP, bad status, timeout), which are not cached, and
   * `GeoConfigError` on a misconfigured provider.
   */
  geocode(query: string, opts: { country?: string; timeoutMs?: number }): Promise<ResolvedPlace | null>;
}

/**
 * One server geocoder. A provider lives in its own file in this folder and is
 * listed once in `index.ts`.
 */
export interface GeocoderDef {
  /** The `MAP_PROVIDER` value that selects it. */
  name: string;
  /** Why the settings cannot work, checked at startup, or null. */
  settingsError?(settings: GeocoderSettings): string | null;
  create(settings: GeocoderSettings): Geocoder;
}

/** The settings check for a provider that needs `MAP_PROVIDER_API_KEY`. */
export const requireApiKey = (settings: GeocoderSettings): string | null =>
  settings.apiKey ? null : `MAP_PROVIDER=${settings.provider} requires MAP_PROVIDER_API_KEY.`;

/** Fetch options with an optional timeout. */
export const requestInit = (timeoutMs?: number): RequestInit | undefined =>
  timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : undefined;

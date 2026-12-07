import type { Coordinates, PlacePrecision, ResolvedPlace } from '../geo_resolver';
import { requestInit, type GeocoderDef } from './types';

/** Pure: first valid Photon feature -> coords. Exported for testing. */
export function parsePhotonFeatures(json: unknown): Coordinates | null {
  const features =
    (json as { features?: Array<{ geometry?: { coordinates?: [number, number] } }> })
      ?.features ?? [];
  for (const f of features) {
    const coords = f.geometry?.coordinates;
    if (coords && coords.length === 2) {
      const [lng, lat] = coords;
      if (typeof lat === 'number' && typeof lng === 'number') return { lat, lng };
    }
  }
  return null;
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    countrycode?: string;
    type?: string;
    name?: string;
    city?: string;
    state?: string;
  };
}

/**
 * Photon feature types too coarse to stand in for an address: a country- or
 * state-level answer is a not-found, not a pin.
 */
const COARSE_PHOTON_TYPES = new Set(['country', 'state']);

/**
 * Pure: the first usable Photon feature → coords. Exported for testing.
 *
 * With no `country` this is `parsePhotonFeatures`. With a country it is the
 * first feature inside that country and finer than state level. The country
 * check is required because older Photon servers ignore `countrycode`.
 */
export function pickPhotonFeature(json: unknown, country?: string): Coordinates | null {
  if (!country) return parsePhotonFeatures(json);
  const features = (json as { features?: PhotonFeature[] })?.features ?? [];
  for (const f of features) {
    const p = f.properties ?? {};
    if (p.countrycode?.toUpperCase() !== country) continue;
    if (p.type && COARSE_PHOTON_TYPES.has(p.type)) continue;
    const found = parsePhotonFeatures({ features: [f] });
    if (found) return found;
  }
  return null;
}

/**
 * Pure: the Photon request URL. Exported for testing. With a country it adds
 * `countrycode` and asks for a few results, so the backstop filter in
 * `pickPhotonFeature` still has an in-country match to fall back on.
 */
export function buildPhotonUrl(query: string, baseUrl: string, country?: string): string {
  const base = `${baseUrl.replace(/\/$/, '')}/api?q=${encodeURIComponent(query)}`;
  return country ? `${base}&limit=5&countrycode=${country}` : `${base}&limit=1`;
}

async function resolveWithPhoton(
  query: string,
  baseUrl: string,
  country?: string,
  timeoutMs?: number,
): Promise<ResolvedPlace | null> {
  const res = await fetch(buildPhotonUrl(query, baseUrl, country), requestInit(timeoutMs));
  if (!res.ok) throw new Error(`photon http ${res.status}`);
  // Every feature foreign or too coarse is a definitive not-found → cacheable.
  return pickPhotonPlace(await res.json(), query, country);
}

/** Pure: how precisely a Photon feature type (or a postcode query) pins a place. */
export function photonPrecision(type: string | undefined, query: string): PlacePrecision {
  if (/^\s*\d{4,6}\s*$/.test(query)) return 'postal_code';
  if (type === 'city') return 'city';
  if (type === 'county') return 'district';
  return 'locality';
}

/** Pure: the feature `pickPhotonFeature` would choose, with label and precision. */
export function pickPhotonPlace(
  json: unknown,
  query: string,
  country?: string,
): ResolvedPlace | null {
  const features = (json as { features?: PhotonFeature[] })?.features ?? [];
  for (const f of features) {
    const point = pickPhotonFeature({ features: [f] }, country);
    if (!point) continue;
    const p = f.properties ?? {};
    const parts = [p.name, p.city, p.state]
      .map((v) => v?.trim() ?? '')
      .filter((v, i, all) => v && v !== all.slice(0, i).reverse().find(Boolean));
    return {
      point,
      label: parts.join(', ') || query.trim(),
      precision: photonPrecision(p.type, query),
    };
  }
  return null;
}

/** Photon (OpenStreetMap) geocoder, used with the `leaflet` map. Needs no key. */
export const photonGeocoder: GeocoderDef = {
  name: 'leaflet',
  create: (settings) => ({
    name: 'leaflet',
    geocode: (query, opts) => resolveWithPhoton(query, settings.photonUrl, opts.country, opts.timeoutMs),
  }),
};

import { getRuntimeEnv } from '@/lib/runtime-env';
import { activeMapProviderName } from '@/lib/map-provider-name';

export type MapProviderName = 'leaflet' | 'google-maps' | 'mappls';

const KNOWN_PROVIDERS: readonly MapProviderName[] = ['leaflet', 'google-maps', 'mappls'];

/** Public OSM tile server; not meant for production traffic. */
export const PUBLIC_OSM_TILES_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
/** Public Photon server; not meant for production traffic. */
export const PUBLIC_PHOTON_URL = 'https://photon.komoot.io';

/** Whether `name` is a provider this build knows. */
export function isKnownMapProvider(name: string): name is MapProviderName {
  return (KNOWN_PROVIDERS as readonly string[]).includes(name);
}

/**
 * The browser map key (`VITE_MAP_PROVIDER_API_KEY`). For one release a
 * `google-maps` deployment may still set the old `VITE_GOOGLE_MAPS_API_KEY`.
 */
export function mapProviderApiKey(name: string = activeMapProviderName()): string | undefined {
  const key = getRuntimeEnv('VITE_MAP_PROVIDER_API_KEY') as string | undefined;
  if (key) return key;
  if (name === 'google-maps') return (getRuntimeEnv('VITE_GOOGLE_MAPS_API_KEY') as string | undefined) || undefined;
  return undefined;
}

/**
 * Why the provider `name` cannot run, or null when it can. Unknown names and
 * `mappls` without `VITE_MAPPLS_PLAN=premium` fail closed: no map and no place
 * search, never another provider's.
 */
export function mapProviderConfigError(name: string = activeMapProviderName()): string | null {
  if (!isKnownMapProvider(name)) return `unknown VITE_MAP_PROVIDER "${name}"`;
  if (name === 'mappls' && getRuntimeEnv('VITE_MAPPLS_PLAN') !== 'premium') {
    return 'VITE_MAP_PROVIDER is mappls but VITE_MAPPLS_PLAN is not premium';
  }
  return null;
}

const warned = new Set<string>();

function withPublicDefault(value: string | undefined, fallback: string, setting: string): string {
  if (value) return value;
  if (!warned.has(setting)) {
    warned.add(setting);
    console.warn(`${setting} is unset; using the public server ${fallback}, which is not meant for production traffic`);
  }
  return fallback;
}

/** Leaflet tile URL template (`VITE_MAP_TILES_URL`), else the public OSM server with a warning. */
export function mapTilesUrl(): string {
  return withPublicDefault(getRuntimeEnv('VITE_MAP_TILES_URL') as string | undefined, PUBLIC_OSM_TILES_URL, 'VITE_MAP_TILES_URL');
}

/**
 * Photon URL for Leaflet place search (`VITE_MAP_SEARCH_URL`, or the old
 * `VITE_PHOTON_URL` for one release), else the public server with a warning.
 */
export function mapSearchUrl(): string {
  const value =
    (getRuntimeEnv('VITE_MAP_SEARCH_URL') as string | undefined) ||
    (getRuntimeEnv('VITE_PHOTON_URL') as string | undefined);
  return withPublicDefault(value || undefined, PUBLIC_PHOTON_URL, 'VITE_MAP_SEARCH_URL');
}

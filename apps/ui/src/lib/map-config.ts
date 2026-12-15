import { getRuntimeEnv } from '@/lib/runtime-env';

/** Public OSM tile server; not meant for production traffic. */
export const PUBLIC_OSM_TILES_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
/** Public Photon server; not meant for production traffic. */
export const PUBLIC_PHOTON_URL = 'https://photon.komoot.io';

/**
 * The browser map key (`VITE_MAP_PROVIDER_API_KEY`), else the provider's old
 * setting `legacyKey` when it still reads one (for one release).
 */
export function mapProviderApiKey(legacyKey?: keyof ImportMetaEnv): string | undefined {
  const key = getRuntimeEnv('VITE_MAP_PROVIDER_API_KEY') as string | undefined;
  if (key) return key;
  return legacyKey ? (getRuntimeEnv(legacyKey) as string | undefined) || undefined : undefined;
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

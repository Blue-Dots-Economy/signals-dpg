import { getRuntimeEnv } from '@/lib/runtime-env';

/** The deployment's map provider (`VITE_MAP_PROVIDER`, default `leaflet`); it picks both the map and place search. */
export function activeMapProviderName(): string {
  return getRuntimeEnv('VITE_MAP_PROVIDER') ?? 'leaflet';
}

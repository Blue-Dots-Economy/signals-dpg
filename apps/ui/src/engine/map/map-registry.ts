import type { MapProvider, MapProviderProps } from '../types';
import type React from 'react';
import { activeMapProviderName } from '@/lib/map-provider-name';
import type { GeoProvider, LatLng } from '@/lib/geo/types';
import { NoAttribution } from '@/components/map/map-attribution';

/**
 * Everything one map provider supplies; one setting picks them together. A
 * provider lives in its own folder under `components/map/providers/<name>/`
 * and registers its definition from that folder's `index.tsx`.
 */
export interface MapProviderDef {
  name: string;
  /** The map component. */
  readonly Map: React.ComponentType<MapProviderProps>;
  /** Place search for the location boxes, restricted to `country` (ISO-2). */
  placeSearch(country?: string): GeoProvider;
  /** "Powered by" line shown under the suggestion list. */
  Attribution: React.ComponentType;
  /** Desktop directions link; phones keep their own map apps. */
  directionsUrl(dest: LatLng, label?: string): string;
  /** Why this provider cannot run with the current settings, or null. */
  configError?(): string | null;
}

/** Returns no suggestions, for a deployment whose place search is not configured. */
export const NO_PLACE_SEARCH: GeoProvider = { suggest: () => Promise.resolve([]) };

/** Google Maps directions, the app's original link; also used when the provider is unusable. */
export const googleDirectionsUrl = (dest: LatLng): string =>
  `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}`;

const providers = new Map<string, MapProviderDef>();
let activeProviderName = activeMapProviderName();

/**
 * Registers a map provider. A full definition comes from the provider's folder;
 * a bare `{ name, component }` registers a map only (no search, no attribution).
 */
export function registerMapProvider(provider: MapProviderDef | MapProvider): void {
  const def: MapProviderDef =
    'component' in provider
      ? {
          name: provider.name,
          Map: provider.component,
          placeSearch: () => NO_PLACE_SEARCH,
          Attribution: NoAttribution,
          directionsUrl: googleDirectionsUrl,
        }
      : provider;
  providers.set(def.name, def);
}

export function setActiveMapProvider(name: string): void {
  if (!providers.has(name)) {
    throw new Error(`Map provider "${name}" is not registered`);
  }
  activeProviderName = name;
}

/**
 * The active map component. Throws when it is not registered or its config is
 * invalid; `MapErrorBoundary` turns that into the map-unavailable notice.
 */
export function getActiveMapProvider(): React.ComponentType<MapProviderProps> {
  const def = providers.get(activeProviderName);
  if (!def) {
    throw new Error(
      `No active map provider "${activeProviderName}". Registered: ${[...providers.keys()].join(', ')}`
    );
  }
  const configError = def.configError?.();
  if (configError) throw new Error(`Map provider "${def.name}" is not usable: ${configError}`);
  return def.Map;
}

export function getRegisteredProviders(): string[] {
  return [...providers.keys()];
}

/**
 * The deployment's provider (`VITE_MAP_PROVIDER`). An unknown name, or a
 * provider whose own settings check fails, fails closed: the map shows its
 * error and search returns nothing, never another provider's places.
 */
export function getActiveProvider(): MapProviderDef {
  const name = activeMapProviderName();
  const def = providers.get(name);
  const problem = def ? def.configError?.() : `unknown VITE_MAP_PROVIDER "${name}"`;
  if (problem) console.error(`Map provider is off: ${problem}`);
  if (!def || problem) {
    return {
      name,
      get Map() {
        return getActiveMapProvider();
      },
      placeSearch: () => NO_PLACE_SEARCH,
      Attribution: NoAttribution,
      directionsUrl: googleDirectionsUrl,
    };
  }
  return def;
}

import type { MapProvider, MapProviderProps } from '../types';
import type React from 'react';
import { activeMapProviderName } from '@/lib/map-provider-name';
import { mapProviderApiKey, mapProviderConfigError, mapSearchUrl, type MapProviderName } from '@/lib/map-config';
import type { GeoProvider, LatLng } from '@/lib/geo/types';
import { createPhotonProvider } from '@/lib/geo/photon';
import { createGooglePlacesProvider } from '@/lib/geo/google-places';
import { createMapplsPlaceSearch } from '@/lib/geo/mappls-search';
import { googleDirectionsUrl, mapplsDirectionsUrl, osmDirectionsUrl } from '@/lib/geo/directions-links';
import {
  GoogleAttribution,
  MapplsAttribution,
  NoAttribution,
  OsmAttribution,
} from '@/components/map/map-attribution';

const providers = new Map<string, React.ComponentType<MapProviderProps>>();
let activeProviderName = activeMapProviderName();

/**
 * Registers a map component. Each provider module registers itself on import,
 * so only pages that draw a map load the map SDKs.
 */
export function registerMapProvider(provider: MapProvider): void {
  providers.set(provider.name, provider.component);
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
  const configError = activeProviderName === 'mappls' ? mapProviderConfigError('mappls') : null;
  if (configError) throw new Error(`Map provider "mappls" is not usable: ${configError}`);
  const provider = providers.get(activeProviderName);
  if (!provider) {
    throw new Error(
      `No active map provider "${activeProviderName}". Registered: ${[...providers.keys()].join(', ')}`
    );
  }
  return provider;
}

export function getRegisteredProviders(): string[] {
  return [...providers.keys()];
}

/** Everything one map provider supplies; one setting picks them together. */
export interface MapProviderDef {
  name: string;
  /** The map component; throws like `getActiveMapProvider` when unusable. */
  readonly Map: React.ComponentType<MapProviderProps>;
  /** Place search for the location boxes, restricted to `country` (ISO-2). */
  placeSearch(country?: string): GeoProvider;
  /** "Powered by" line shown under the suggestion list. */
  Attribution: React.ComponentType;
  /** Desktop directions link; phones keep their own map apps. */
  directionsUrl(dest: LatLng, label?: string): string;
}

/** Returns no suggestions, for a deployment whose place search is not configured. */
const NO_PLACE_SEARCH: GeoProvider = { suggest: () => Promise.resolve([]) };

type ProviderParts = Omit<MapProviderDef, 'name' | 'Map'>;

const PROVIDER_PARTS: Record<MapProviderName, ProviderParts> = {
  leaflet: {
    placeSearch: (country) => createPhotonProvider(mapSearchUrl(), country),
    Attribution: OsmAttribution,
    directionsUrl: osmDirectionsUrl,
  },
  'google-maps': {
    placeSearch: (country) => {
      const apiKey = mapProviderApiKey('google-maps');
      if (apiKey) return createGooglePlacesProvider(apiKey, country);
      console.error('Place search is off: VITE_MAP_PROVIDER is google-maps but VITE_MAP_PROVIDER_API_KEY is unset');
      return NO_PLACE_SEARCH;
    },
    Attribution: GoogleAttribution,
    directionsUrl: googleDirectionsUrl,
  },
  mappls: {
    placeSearch: () => {
      const apiKey = mapProviderApiKey('mappls');
      if (apiKey) return createMapplsPlaceSearch(apiKey);
      console.error('Place search is off: VITE_MAP_PROVIDER is mappls but VITE_MAP_PROVIDER_API_KEY is unset');
      return NO_PLACE_SEARCH;
    },
    Attribution: MapplsAttribution,
    directionsUrl: mapplsDirectionsUrl,
  },
};

/** Fail-closed parts: no search, no attribution, today's directions link. */
const UNUSABLE_PARTS: ProviderParts = {
  placeSearch: () => NO_PLACE_SEARCH,
  Attribution: NoAttribution,
  directionsUrl: googleDirectionsUrl,
};

/**
 * The deployment's provider (`VITE_MAP_PROVIDER`). An unknown name, or
 * `mappls` without the premium plan, fails closed: the map shows its error and
 * search returns nothing, never another provider's places.
 */
export function getActiveProvider(): MapProviderDef {
  const name = activeMapProviderName();
  const configError = mapProviderConfigError(name);
  if (configError) console.error(`Map provider is off: ${configError}`);
  const parts = configError ? UNUSABLE_PARTS : PROVIDER_PARTS[name as MapProviderName];
  return {
    name,
    get Map() {
      return getActiveMapProvider();
    },
    ...parts,
  };
}

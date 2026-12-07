import { registerMapProvider, NO_PLACE_SEARCH } from '@/engine/map/map-registry';
import { AttributionLine } from '@/components/map/map-attribution';
import { createMapplsPlaceSearch } from '@/lib/geo/mappls-search';
import { getRuntimeEnv } from '@/lib/runtime-env';
import { mapProviderApiKey } from '@/lib/map-config';
import { MapplsMapProvider } from '../mappls-provider';

/** Mappls attribution (MapmyIndia API branding guidelines). */
function MapplsAttribution() {
  return <AttributionLine>Powered by MapmyIndia</AttributionLine>;
}

registerMapProvider({
  name: 'mappls',
  Map: MapplsMapProvider,
  placeSearch: () => {
    const apiKey = mapProviderApiKey();
    if (apiKey) return createMapplsPlaceSearch(apiKey);
    console.error('Place search is off: VITE_MAP_PROVIDER is mappls but VITE_MAP_PROVIDER_API_KEY is unset');
    return NO_PLACE_SEARCH;
  },
  Attribution: MapplsAttribution,
  directionsUrl: (dest) => `https://mappls.com/direction?places=${dest.lat},${dest.lng}`,
  configError: () =>
    getRuntimeEnv('VITE_MAPPLS_PLAN') === 'premium'
      ? null
      : 'VITE_MAP_PROVIDER is mappls but VITE_MAPPLS_PLAN is not premium',
});

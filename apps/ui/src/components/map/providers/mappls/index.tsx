import { registerMapProvider, NO_PLACE_SEARCH } from '@/engine/map/map-registry';
import { AttributionLine } from '@/components/map/map-attribution';
import { createMapplsPlaceSearch } from '@/lib/geo/mappls-search';
import { mapProviderApiKey } from '@/lib/map-config';
import { MapplsMapProvider } from '../mappls-provider';

/** Official Mappls logo, centred under the suggestions (MapmyIndia branding guidelines). */
function MapplsAttribution() {
  return (
    <AttributionLine align="center">
      <img src="/map-providers/mappls-logo.png" alt="Mappls MapmyIndia" className="inline-block h-6 w-auto" />
    </AttributionLine>
  );
}

registerMapProvider({
  name: 'mappls',
  Map: MapplsMapProvider,
  placeSearch: (country) => {
    const apiKey = mapProviderApiKey();
    if (apiKey) return createMapplsPlaceSearch(apiKey, country);
    console.error('Place search is off: VITE_MAP_PROVIDER is mappls but VITE_MAP_PROVIDER_API_KEY is unset');
    return NO_PLACE_SEARCH;
  },
  Attribution: MapplsAttribution,
  directionsUrl: (dest) => `https://mappls.com/direction?places=${dest.lat},${dest.lng}`,
});

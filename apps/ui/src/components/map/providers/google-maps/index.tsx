import { registerMapProvider, NO_PLACE_SEARCH } from '@/engine/map/map-registry';
import { AttributionLine } from '@/components/map/map-attribution';
import { createGooglePlacesProvider } from '@/lib/geo/google-places';
import { mapProviderApiKey } from '@/lib/map-config';
import { GoogleMapProvider } from '../google-maps-provider';

/** The old key setting, still read for one release. */
export const GOOGLE_LEGACY_KEY = 'VITE_GOOGLE_MAPS_API_KEY';

/** Google Places attribution. */
function GoogleAttribution() {
  return <AttributionLine>Powered by Google</AttributionLine>;
}

registerMapProvider({
  name: 'google-maps',
  Map: GoogleMapProvider,
  placeSearch: (country) => {
    const apiKey = mapProviderApiKey(GOOGLE_LEGACY_KEY);
    if (apiKey) return createGooglePlacesProvider(apiKey, country);
    console.error('Place search is off: VITE_MAP_PROVIDER is google-maps but VITE_MAP_PROVIDER_API_KEY is unset');
    return NO_PLACE_SEARCH;
  },
  Attribution: GoogleAttribution,
  directionsUrl: (dest) => `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}`,
});

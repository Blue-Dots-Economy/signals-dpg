import { registerMapProvider } from '@/engine/map/map-registry';
import { AttributionLine } from '@/components/map/map-attribution';
import { createPhotonProvider } from '@/lib/geo/photon';
import { mapSearchUrl } from '@/lib/map-config';
import { LeafletMapProvider } from '../leaflet-provider';

/** OpenStreetMap licence notice for Photon results. */
function OsmAttribution() {
  return (
    <AttributionLine>
      ©{' '}
      <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer" className="underline">
        OpenStreetMap
      </a>{' '}
      contributors
    </AttributionLine>
  );
}

registerMapProvider({
  name: 'leaflet',
  Map: LeafletMapProvider,
  placeSearch: (country) => createPhotonProvider(mapSearchUrl(), country),
  Attribution: OsmAttribution,
  directionsUrl: (dest) => `https://www.openstreetmap.org/directions?to=${dest.lat},${dest.lng}`,
});

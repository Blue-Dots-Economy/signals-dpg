import type { LatLng } from './types';

/** Google Maps directions to `dest`. */
export function googleDirectionsUrl(dest: LatLng): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${dest.lat},${dest.lng}`;
}

/** Mappls directions to `dest`. */
export function mapplsDirectionsUrl(dest: LatLng): string {
  return `https://mappls.com/direction?places=${dest.lat},${dest.lng}`;
}

/** OpenStreetMap directions to `dest`. */
export function osmDirectionsUrl(dest: LatLng): string {
  return `https://www.openstreetmap.org/directions?to=${dest.lat},${dest.lng}`;
}

import type { GeoProvider, GeoSuggestion, LatLng } from './types';

/**
 * The map point for a picked suggestion: its own coordinates, else the
 * provider's `resolve`. Null when neither gives a point.
 */
export function pickPoint(
  provider: GeoProvider,
  suggestion: GeoSuggestion,
  signal?: AbortSignal,
): Promise<LatLng | null> {
  if (suggestion.lat !== undefined && suggestion.lng !== undefined) {
    return Promise.resolve({ lat: suggestion.lat, lng: suggestion.lng });
  }
  if (provider.resolve) return provider.resolve(suggestion, signal);
  return Promise.resolve(null);
}

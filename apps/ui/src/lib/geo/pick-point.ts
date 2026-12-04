import { GeoConfigError } from './geo-config-error';
import type { GeoProvider, GeoSuggestion, LatLng } from './types';

/**
 * The map point for a picked suggestion: its own coordinates, else the
 * provider's `resolve`. Null when neither gives a point. Rethrows
 * `GeoConfigError`, which is a configuration fault, not a not-found.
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

/**
 * `pickPoint` for the forms: a `GeoConfigError` is logged and the pick is kept
 * as text without a point, as with a missing map key.
 */
export async function pickPointForForm(
  provider: GeoProvider,
  suggestion: GeoSuggestion,
  signal?: AbortSignal,
): Promise<LatLng | null> {
  try {
    return await pickPoint(provider, suggestion, signal);
  } catch (err) {
    if (!(err instanceof GeoConfigError)) throw err;
    console.error('Place search is misconfigured; keeping the pick without a point:', err.message);
    return null;
  }
}

import { ConfigError, type GeocoderSettings } from '@dpg/config';
import type { GeocoderDef } from './types';
import { photonGeocoder } from './photon';
import { googleGeocoder } from './google';
import { mapplsGeocoder } from './mappls';

/** Every server geocoder; adding a provider means adding its file and one entry here. */
const GEOCODERS: readonly GeocoderDef[] = [photonGeocoder, googleGeocoder, mapplsGeocoder];

/** The registered geocoder named `name`, if any. */
export function geocoderNamed(name: string): GeocoderDef | undefined {
  return GEOCODERS.find((g) => g.name === name);
}

/**
 * The geocoder for `settings.provider`, after its settings check, so a
 * misconfigured deployment stops at startup.
 *
 * @throws {ConfigError} Unknown `MAP_PROVIDER`, or its settings check fails.
 */
export function findGeocoder(settings: GeocoderSettings): GeocoderDef {
  const def = geocoderNamed(settings.provider);
  if (!def) {
    throw new ConfigError(
      `Unknown MAP_PROVIDER "${settings.provider}". Known: ${GEOCODERS.map((g) => g.name).join(', ')}.`,
    );
  }
  const problem = def.settingsError?.(settings);
  if (problem) throw new ConfigError(problem);
  return def;
}

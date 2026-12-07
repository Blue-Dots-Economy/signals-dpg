import { describe, it, expect } from 'vitest';
import type { GeocoderSettings } from '@dpg/config';
import { findGeocoder, geocoderNamed } from '../geocoders';

const settings = (s: Partial<GeocoderSettings>): GeocoderSettings => ({
  provider: 'leaflet',
  photonUrl: 'https://photon.example',
  warnings: [],
  ...s,
});

describe('findGeocoder', () => {
  it('registers leaflet, google-maps and mappls', () => {
    expect(['leaflet', 'google-maps', 'mappls'].map((n) => geocoderNamed(n)?.name)).toEqual([
      'leaflet',
      'google-maps',
      'mappls',
    ]);
  });

  it('refuses an unknown MAP_PROVIDER', () => {
    expect(() => findGeocoder(settings({ provider: 'osm' }))).toThrow(/Unknown MAP_PROVIDER "osm"/);
  });

  it('refuses google-maps or mappls without a key', () => {
    expect(() => findGeocoder(settings({ provider: 'google-maps' }))).toThrow(/MAP_PROVIDER_API_KEY/);
    expect(() => findGeocoder(settings({ provider: 'mappls' }))).toThrow(/MAP_PROVIDER_API_KEY/);
  });

  it('accepts mappls with a key', () => {
    expect(findGeocoder(settings({ provider: 'mappls', apiKey: 'k' })).name).toBe('mappls');
  });

  it('refuses mappls with a GEOCODING_COUNTRY other than IN', () => {
    expect(() => findGeocoder(settings({ provider: 'mappls', apiKey: 'k', country: 'US' }))).toThrow(
      /GEOCODING_COUNTRY=US/,
    );
  });

  it('accepts mappls with GEOCODING_COUNTRY=IN', () => {
    expect(findGeocoder(settings({ provider: 'mappls', apiKey: 'k', country: 'IN' })).name).toBe('mappls');
  });

  it('accepts leaflet without a key', () => {
    expect(findGeocoder(settings({})).name).toBe('leaflet');
  });
});

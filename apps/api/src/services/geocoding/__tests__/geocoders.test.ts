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
    expect(() => findGeocoder(settings({ provider: 'mappls', plan: 'premium' }))).toThrow(/MAP_PROVIDER_API_KEY/);
  });

  it('refuses mappls without MAPPLS_PLAN=premium', () => {
    expect(() => findGeocoder(settings({ provider: 'mappls', apiKey: 'k' }))).toThrow(/MAPPLS_PLAN=premium/);
    expect(findGeocoder(settings({ provider: 'mappls', apiKey: 'k', plan: 'premium' })).name).toBe('mappls');
  });

  it('accepts leaflet without a key', () => {
    expect(findGeocoder(settings({})).name).toBe('leaflet');
  });
});

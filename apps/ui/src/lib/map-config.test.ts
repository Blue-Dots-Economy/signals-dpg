import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as rt from '@/lib/runtime-env';
import {
  mapProviderApiKey,
  mapProviderConfigError,
  mapSearchUrl,
  mapTilesUrl,
  PUBLIC_OSM_TILES_URL,
  PUBLIC_PHOTON_URL,
} from './map-config';

let env: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.restoreAllMocks();
  env = {};
  vi.spyOn(rt, 'getRuntimeEnv').mockImplementation((key) => env[String(key)]);
});

describe('mapProviderApiKey', () => {
  it('reads VITE_MAP_PROVIDER_API_KEY', () => {
    env = { VITE_MAP_PROVIDER_API_KEY: 'new', VITE_GOOGLE_MAPS_API_KEY: 'old' };
    expect(mapProviderApiKey('google-maps')).toBe('new');
  });

  it('falls back to the old Google key for google-maps only', () => {
    env = { VITE_GOOGLE_MAPS_API_KEY: 'old' };
    expect(mapProviderApiKey('google-maps')).toBe('old');
    expect(mapProviderApiKey('mappls')).toBeUndefined();
  });
});

describe('mapProviderConfigError', () => {
  it('fails closed on an unknown provider', () => {
    expect(mapProviderConfigError('osm')).toMatch(/unknown/);
  });

  it('fails closed on mappls without the premium plan', () => {
    expect(mapProviderConfigError('mappls')).toMatch(/VITE_MAPPLS_PLAN/);
    env = { VITE_MAPPLS_PLAN: 'premium' };
    expect(mapProviderConfigError('mappls')).toBeNull();
  });

  it('accepts leaflet and google-maps', () => {
    expect(mapProviderConfigError('leaflet')).toBeNull();
    expect(mapProviderConfigError('google-maps')).toBeNull();
  });
});

describe('server URLs', () => {
  it('uses the configured tile and search servers', () => {
    env = { VITE_MAP_TILES_URL: 'https://tiles.example/{z}/{x}/{y}.png', VITE_MAP_SEARCH_URL: 'https://photon.example' };
    expect(mapTilesUrl()).toBe('https://tiles.example/{z}/{x}/{y}.png');
    expect(mapSearchUrl()).toBe('https://photon.example');
  });

  it('reads the old VITE_PHOTON_URL for one release', () => {
    env = { VITE_PHOTON_URL: 'https://old-photon.example' };
    expect(mapSearchUrl()).toBe('https://old-photon.example');
  });

  it('falls back to the public servers with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(mapTilesUrl()).toBe(PUBLIC_OSM_TILES_URL);
    expect(mapSearchUrl()).toBe(PUBLIC_PHOTON_URL);
    expect(warn).toHaveBeenCalled();
  });
});

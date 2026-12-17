import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as rt from '@/lib/runtime-env';
import {
  mapProviderApiKey,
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
    expect(mapProviderApiKey('VITE_GOOGLE_MAPS_API_KEY')).toBe('new');
  });

  it('falls back to the legacy key only when one is named', () => {
    env = { VITE_GOOGLE_MAPS_API_KEY: 'old' };
    expect(mapProviderApiKey('VITE_GOOGLE_MAPS_API_KEY')).toBe('old');
    expect(mapProviderApiKey()).toBeUndefined();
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

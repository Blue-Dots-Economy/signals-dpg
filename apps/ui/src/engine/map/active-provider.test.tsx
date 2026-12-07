import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import * as rt from '@/lib/runtime-env';

let env: Record<string, string | undefined> = {};

async function load(next: Record<string, string | undefined>) {
  vi.resetModules();
  env = next;
  const runtime = await import('@/lib/runtime-env');
  vi.spyOn(runtime, 'getRuntimeEnv').mockImplementation((key) => env[String(key)]);
  await import('@/components/map/providers');
  return import('./map-registry');
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(rt, 'getRuntimeEnv').mockImplementation((key) => env[String(key)]);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('getActiveProvider', () => {
  it('bundles Mappls search, attribution and directions', async () => {
    const { getActiveProvider } = await load({ VITE_MAP_PROVIDER: 'mappls', VITE_MAP_PROVIDER_API_KEY: 'web-key' });
    const active = getActiveProvider();
    expect(active.name).toBe('mappls');
    expect(active.placeSearch().resolve).toBeTypeOf('function');
    expect(active.directionsUrl({ lat: 1, lng: 2 })).toBe('https://mappls.com/direction?places=1,2');
    render(<active.Attribution />);
    const credit = screen.getByTestId('map-attribution');
    expect(credit.className).toContain('text-center');
    expect(screen.getByAltText('Mappls MapmyIndia').getAttribute('src')).toBe('/map-providers/mappls-logo.png');
  });

  it('turns Mappls search off without a browser key', async () => {
    const { getActiveProvider } = await load({ VITE_MAP_PROVIDER: 'mappls' });
    const active = getActiveProvider();
    expect(await active.placeSearch().suggest('koramangala')).toEqual([]);
    expect(active.placeSearch().resolve).toBeUndefined();
  });

  it('fails closed for an unknown provider, without falling back to leaflet', async () => {
    const { getActiveProvider } = await load({ VITE_MAP_PROVIDER: 'osm' });
    const active = getActiveProvider();
    expect(await active.placeSearch().suggest('x')).toEqual([]);
    const { container } = render(<active.Attribution />);
    expect(container.textContent).toBe('');
  });

  it('gives leaflet the OpenStreetMap attribution and Google directions', async () => {
    const { getActiveProvider } = await load({ VITE_MAP_PROVIDER: 'leaflet', VITE_MAP_SEARCH_URL: 'https://photon.example' });
    const active = getActiveProvider();
    expect(active.directionsUrl({ lat: 1, lng: 2 })).toBe('https://www.google.com/maps/dir/?api=1&destination=1,2');
    render(<active.Attribution />);
    expect(screen.getByTestId('map-attribution').textContent).toContain('OpenStreetMap');
  });

  it('gives google-maps the Google attribution and directions', async () => {
    const { getActiveProvider } = await load({ VITE_MAP_PROVIDER: 'google-maps', VITE_MAP_PROVIDER_API_KEY: 'k' });
    const active = getActiveProvider();
    expect(active.directionsUrl({ lat: 1, lng: 2 })).toBe('https://www.google.com/maps/dir/?api=1&destination=1,2');
    render(<active.Attribution />);
    expect(screen.getByTestId('map-attribution').textContent).toBe('Powered by Google');
  });
});

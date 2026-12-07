import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AxiosInstance } from 'axios';
import { createMapplsPlaceSearch, mapplsRegion, toMapplsSuggestions } from './mappls-search';
import { GeoConfigError } from './geo-config-error';

const clientWith = (get: ReturnType<typeof vi.fn>) => ({ get }) as unknown as AxiosInstance;
const httpError = (status: number, error?: string) => ({ response: { status, data: { error } } });

/** Fake search plugin: answers each query from `answers`, asynchronously. */
let answers: Record<string, unknown> = {};
const searchCalls: Array<{ query: string; options: unknown }> = [];
function fakeSearch(query: string, options: unknown, callback: (r: unknown) => void) {
  searchCalls.push({ query, options });
  if (query in answers) setTimeout(() => callback(answers[query]), 0);
}

beforeEach(() => {
  answers = {};
  searchCalls.length = 0;
  (window as unknown as { mappls: unknown }).mappls = { search: fakeSearch };
});

afterEach(() => {
  delete (window as unknown as { mappls?: unknown }).mappls;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('toMapplsSuggestions', () => {
  it('maps plugin places to a label and eLoc, skipping incomplete ones', () => {
    expect(
      toMapplsSuggestions([
        { placeName: 'Koramangala', placeAddress: 'Bengaluru, Karnataka, 560095', eLoc: 'OFMHEY' },
        { placeName: 'No eLoc' },
        { placeName: 'Only name', eLoc: 'ABC123' },
      ]),
    ).toEqual([
      { label: 'Koramangala, Bengaluru, Karnataka, 560095', ref: 'OFMHEY' },
      { label: 'Only name', ref: 'ABC123' },
    ]);
  });

  it('is [] for an error object', () => {
    expect(toMapplsSuggestions({ error: 'Provide HTML input or search string' })).toEqual([]);
  });
});

describe('mapplsRegion', () => {
  it('maps IN to IND', () => {
    expect(mapplsRegion('IN')).toBe('IND');
  });

  it('defaults to IND when the country is unset or unmapped', () => {
    expect(mapplsRegion(undefined)).toBe('IND');
    expect(mapplsRegion('US')).toBe('IND');
  });
});

describe('createMapplsPlaceSearch suggest (official search plugin)', () => {
  it('searches India through the plugin with the trimmed query', async () => {
    answers = { koramangala: [{ placeName: 'Koramangala', placeAddress: 'Bengaluru', eLoc: 'OFMHEY' }] };
    const search = createMapplsPlaceSearch('web-key', undefined, clientWith(vi.fn()));
    expect(await search.suggest(' koramangala ')).toEqual([{ label: 'Koramangala, Bengaluru', ref: 'OFMHEY' }]);
    expect(searchCalls).toEqual([{ query: 'koramangala', options: { region: 'IND' } }]);
  });

  it('searches the region for the configured country', async () => {
    answers = { pune: [] };
    const search = createMapplsPlaceSearch('web-key', 'IN', clientWith(vi.fn()));
    await search.suggest('pune');
    expect(searchCalls).toEqual([{ query: 'pune', options: { region: 'IND' } }]);
  });

  it('is [] without calling the plugin for a blank query', async () => {
    const search = createMapplsPlaceSearch('web-key', undefined, clientWith(vi.fn()));
    expect(await search.suggest('  ')).toEqual([]);
    expect(searchCalls).toEqual([]);
  });

  it('is [] when the search is aborted before the plugin answers', async () => {
    const search = createMapplsPlaceSearch('web-key', undefined, clientWith(vi.fn()));
    const controller = new AbortController();
    const pending = search.suggest('slow', controller.signal);
    controller.abort();
    expect(await pending).toEqual([]);
  });

  it('is [] when the plugin never answers', async () => {
    vi.useFakeTimers();
    const search = createMapplsPlaceSearch('web-key', undefined, clientWith(vi.fn()));
    const pending = search.suggest('silent');
    await vi.runAllTimersAsync();
    expect(await pending).toEqual([]);
  });
});

describe('createMapplsPlaceSearch resolve (server place lookup)', () => {
  it('resolves a pick through the API', async () => {
    const get = vi.fn().mockResolvedValue({ data: { lat: 12.93, lng: 77.62 } });
    const search = createMapplsPlaceSearch('web-key', undefined, clientWith(get));
    expect(await search.resolve?.({ label: 'Koramangala', ref: 'OFMHEY' })).toEqual({ lat: 12.93, lng: 77.62 });
    expect(get).toHaveBeenCalledWith('/api/v1/geo/place', expect.objectContaining({ params: { ref: 'OFMHEY' } }));
  });

  it('is null for an unknown place or a passing failure', async () => {
    const notFound = createMapplsPlaceSearch('web-key', undefined, clientWith(vi.fn().mockRejectedValue(httpError(404))));
    expect(await notFound.resolve?.({ label: 'x', ref: 'ZZZZZ9' })).toBeNull();
    const down = createMapplsPlaceSearch(
      'web-key',
      undefined,
      clientWith(vi.fn().mockRejectedValue(httpError(503, 'GEOCODER_UNAVAILABLE'))),
    );
    expect(await down.resolve?.({ label: 'x', ref: 'OFMHEY' })).toBeNull();
  });

  it('throws GeoConfigError when the API reports a configuration error', async () => {
    const search = createMapplsPlaceSearch(
      'web-key',
      undefined,
      clientWith(vi.fn().mockRejectedValue(httpError(503, 'GEO_CONFIG_ERROR'))),
    );
    await expect(search.resolve?.({ label: 'x', ref: 'OFMHEY' })).rejects.toBeInstanceOf(GeoConfigError);
  });
});

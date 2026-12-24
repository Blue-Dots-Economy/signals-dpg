import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMapplsPlaceSearch, mapplsRegion, toMapplsSuggestions, toPinPoint } from './mappls-search';
import { GeoConfigError } from './geo-config-error';


/** Fake search plugin: answers each query from `answers`, asynchronously. */
let answers: Record<string, unknown> = {};
const searchCalls: Array<{ query: string; options: unknown }> = [];
function fakeSearch(query: string, options: unknown, callback: (r: unknown) => void) {
  searchCalls.push({ query, options });
  if (query in answers) setTimeout(() => callback(answers[query]), 0);
}

/** Fake getPinDetails: answers each eLoc from `pins`, asynchronously. */
let pins: Record<string, unknown> = {};
const pinCalls: unknown[] = [];
function fakePinDetails(options: { pin: string }, callback: (d: unknown) => void) {
  pinCalls.push(options);
  if (options.pin in pins) setTimeout(() => callback(pins[options.pin]), 0);
}

beforeEach(() => {
  answers = {};
  pins = {};
  searchCalls.length = 0;
  pinCalls.length = 0;
  (window as unknown as { mappls: unknown }).mappls = { search: fakeSearch, getPinDetails: fakePinDetails };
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
    const search = createMapplsPlaceSearch('web-key', undefined);
    expect(await search.suggest(' koramangala ')).toEqual([{ label: 'Koramangala, Bengaluru', ref: 'OFMHEY' }]);
    expect(searchCalls).toEqual([{ query: 'koramangala', options: { region: 'IND' } }]);
  });

  it('searches the region for the configured country', async () => {
    answers = { pune: [] };
    const search = createMapplsPlaceSearch('web-key', 'IN');
    await search.suggest('pune');
    expect(searchCalls).toEqual([{ query: 'pune', options: { region: 'IND' } }]);
  });

  it('is [] without calling the plugin for a blank query', async () => {
    const search = createMapplsPlaceSearch('web-key', undefined);
    expect(await search.suggest('  ')).toEqual([]);
    expect(searchCalls).toEqual([]);
  });

  it('is [] when the search is aborted before the plugin answers', async () => {
    const search = createMapplsPlaceSearch('web-key', undefined);
    const controller = new AbortController();
    const pending = search.suggest('slow', controller.signal);
    controller.abort();
    expect(await pending).toEqual([]);
  });

  it('is [] when the plugin fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    delete (window as unknown as { mappls?: unknown }).mappls;
    const pending = createMapplsPlaceSearch('blocked-search-key').suggest('pune');
    const script = [...document.head.querySelectorAll('script')].find((s) => s.src.includes('blocked-search-key'));
    script?.dispatchEvent(new Event('error'));
    expect(await pending).toEqual([]);
  });

  it('is [] when the plugin never answers', async () => {
    vi.useFakeTimers();
    const search = createMapplsPlaceSearch('web-key', undefined);
    const pending = search.suggest('silent');
    await vi.runAllTimersAsync();
    expect(await pending).toEqual([]);
  });
});

describe('toPinPoint', () => {
  it('reads the point of a known eLoc', () => {
    expect(toPinPoint({ data: { eloc: 'OFMHEY', latitude: 12.93, longitude: '77.62' } })).toEqual({ lat: 12.93, lng: 77.62 });
  });

  it('is null for an unknown eLoc or no answer', () => {
    expect(toPinPoint({ data: {} })).toBeNull();
    expect(toPinPoint(null)).toBeNull();
  });

  it('throws GeoConfigError for a known eLoc without coordinates', () => {
    expect(() => toPinPoint({ data: { eloc: 'OFMHEY' } })).toThrow(GeoConfigError);
  });
});

describe('createMapplsPlaceSearch resolve (getPinDetails in the browser)', () => {
  it('resolves a pick from the eLoc', async () => {
    pins = { OFMHEY: { data: { eloc: 'OFMHEY', latitude: 12.93, longitude: 77.62 } } };
    const search = createMapplsPlaceSearch('web-key');
    expect(await search.resolve?.({ label: 'Koramangala', ref: 'OFMHEY' })).toEqual({ lat: 12.93, lng: 77.62 });
    expect(pinCalls).toEqual([{ pin: 'OFMHEY' }]);
  });

  it('is null for an unknown eLoc, a suggestion without one, or an aborted pick', async () => {
    pins = { ZZZZZ9: { data: {} } };
    const search = createMapplsPlaceSearch('web-key');
    expect(await search.resolve?.({ label: 'x', ref: 'ZZZZZ9' })).toBeNull();
    expect(await search.resolve?.({ label: 'x' })).toBeNull();
    const controller = new AbortController();
    const pending = search.resolve?.({ label: 'x', ref: 'SLOW01' }, controller.signal);
    controller.abort();
    expect(await pending).toBeNull();
  });

  it('is null when getPinDetails never answers', async () => {
    vi.useFakeTimers();
    const search = createMapplsPlaceSearch('web-key');
    const pending = search.resolve?.({ label: 'x', ref: 'SILENT' });
    await vi.runAllTimersAsync();
    expect(await pending).toBeNull();
  });

  it('is null when the plugin has no getPinDetails or fails to load', async () => {
    (window as unknown as { mappls: unknown }).mappls = { search: fakeSearch };
    expect(await createMapplsPlaceSearch('web-key').resolve?.({ label: 'x', ref: 'OFMHEY' })).toBeNull();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    delete (window as unknown as { mappls?: unknown }).mappls;
    const pending = createMapplsPlaceSearch('blocked-key').resolve?.({ label: 'x', ref: 'OFMHEY' });
    const script = [...document.head.querySelectorAll('script')].find((s) => s.src.includes('blocked-key'));
    script?.dispatchEvent(new Event('error'));
    expect(await pending).toBeNull();
  });

  it('throws GeoConfigError when the web key returns no coordinates', async () => {
    pins = { OFMHEY: { data: { eloc: 'OFMHEY' } } };
    await expect(createMapplsPlaceSearch('web-key').resolve?.({ label: 'x', ref: 'OFMHEY' })).rejects.toBeInstanceOf(
      GeoConfigError,
    );
  });
});

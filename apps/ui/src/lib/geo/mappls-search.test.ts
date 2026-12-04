import { describe, it, expect, vi } from 'vitest';
import type { AxiosInstance } from 'axios';
import { createMapplsPlaceSearch } from './mappls-search';
import { GeoConfigError } from './geo-config-error';

const clientWith = (get: ReturnType<typeof vi.fn>) => ({ get }) as unknown as AxiosInstance;
const httpError = (status: number, error?: string) => ({ response: { status, data: { error } } });

describe('createMapplsPlaceSearch', () => {
  it('suggests through the API with eLoc refs and no points', async () => {
    const get = vi.fn().mockResolvedValue({ data: { suggestions: [{ label: 'Koramangala, Bengaluru', ref: 'OFMHEY' }] } });
    const search = createMapplsPlaceSearch(clientWith(get));
    expect(await search.suggest(' koramangala ')).toEqual([{ label: 'Koramangala, Bengaluru', ref: 'OFMHEY' }]);
    expect(get).toHaveBeenCalledWith('/api/v1/geo/suggest', expect.objectContaining({ params: { q: 'koramangala' } }));
  });

  it('never throws from suggest', async () => {
    const search = createMapplsPlaceSearch(clientWith(vi.fn().mockRejectedValue(httpError(503))));
    expect(await search.suggest('abc')).toEqual([]);
  });

  it('resolves a pick through the API', async () => {
    const get = vi.fn().mockResolvedValue({ data: { lat: 12.93, lng: 77.62 } });
    const search = createMapplsPlaceSearch(clientWith(get));
    expect(await search.resolve?.({ label: 'Koramangala', ref: 'OFMHEY' })).toEqual({ lat: 12.93, lng: 77.62 });
    expect(get).toHaveBeenCalledWith('/api/v1/geo/place', expect.objectContaining({ params: { ref: 'OFMHEY' } }));
  });

  it('is null for an unknown place or a passing failure', async () => {
    expect(
      await createMapplsPlaceSearch(clientWith(vi.fn().mockRejectedValue(httpError(404)))).resolve?.({ label: 'x', ref: 'ZZZZZ9' }),
    ).toBeNull();
    expect(
      await createMapplsPlaceSearch(clientWith(vi.fn().mockRejectedValue(httpError(503, 'GEOCODER_UNAVAILABLE')))).resolve?.({
        label: 'x',
        ref: 'OFMHEY',
      }),
    ).toBeNull();
  });

  it('throws GeoConfigError when the API reports a configuration error', async () => {
    const search = createMapplsPlaceSearch(clientWith(vi.fn().mockRejectedValue(httpError(503, 'GEO_CONFIG_ERROR'))));
    await expect(search.resolve?.({ label: 'x', ref: 'OFMHEY' })).rejects.toBeInstanceOf(GeoConfigError);
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  mapplsPrecision,
  parseMapplsPlaceDetails,
  pickMapplsPlace,
  placeWithMappls,
  resolveWithMappls,
} from '../geocoders/mappls';
import { GeoConfigError, GeoQuotaError } from '../geo_errors';

const geocode = (extra: Record<string, unknown> = {}) => ({
  copResults: {
    formattedAddress: '12th Main Road, Indiranagar, Bengaluru',
    latitude: 12.970316,
    longitude: 77.642101,
    geocodeLevel: 'street',
    confidenceScore: 0.8,
    ...extra,
  },
});

const response = (status: number, body?: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  body: { cancel: vi.fn().mockResolvedValue(undefined) },
  clone() {
    return this;
  },
});

afterEach(() => vi.unstubAllGlobals());

describe('pickMapplsPlace', () => {
  it('returns the point, label and precision', () => {
    expect(pickMapplsPlace(geocode(), 'q')).toEqual({
      point: { lat: 12.970316, lng: 77.642101 },
      label: '12th Main Road, Indiranagar, Bengaluru',
      precision: 'locality',
    });
  });

  it('accepts a match whatever its confidence score', () => {
    expect(pickMapplsPlace(geocode({ confidenceScore: 0 }), 'q')).not.toBeNull();
  });

  it('is not found for state- or country-level matches', () => {
    expect(pickMapplsPlace(geocode({ geocodeLevel: 'state', confidenceScore: 1 }), 'q')).toBeNull();
    expect(pickMapplsPlace(geocode({ geocodeLevel: 'country', confidenceScore: 1 }), 'q')).toBeNull();
  });

  it('is not found without a result', () => {
    expect(pickMapplsPlace({}, 'q')).toBeNull();
  });

  it('accepts string coordinates and an array result', () => {
    const body = { copResults: [{ ...geocode().copResults, latitude: '12.9', longitude: '77.6' }] };
    expect(pickMapplsPlace(body, 'q')?.point).toEqual({ lat: 12.9, lng: 77.6 });
  });

  it('throws GeoConfigError for a match without coordinates', () => {
    expect(() =>
      pickMapplsPlace(geocode({ latitude: undefined, longitude: undefined }), 'q'),
    ).toThrow(GeoConfigError);
  });
});

describe('mapplsPrecision', () => {
  it('maps geocode levels', () => {
    expect(mapplsPrecision('pincode')).toBe('postal_code');
    expect(mapplsPrecision('city')).toBe('city');
    expect(mapplsPrecision('district')).toBe('district');
    expect(mapplsPrecision('poi')).toBe('locality');
    expect(mapplsPrecision(undefined)).toBe('locality');
  });
});

describe('resolveWithMappls', () => {
  it('sends the address and key and returns the place', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200, geocode()));
    vi.stubGlobal('fetch', fetchMock);
    const place = await resolveWithMappls('Indiranagar', 'cloud-key', 1500);
    expect(place?.point).toEqual({ lat: 12.970316, lng: 77.642101 });
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe('https://search.mappls.com/search/address/geocode');
    expect(url.searchParams.get('address')).toBe('Indiranagar');
    expect(url.searchParams.get('access_token')).toBe('cloud-key');
  });

  it('is not found on 204', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(204)));
    expect(await resolveWithMappls('x', 'k')).toBeNull();
  });

  it('cancels the unread body of a 204', async () => {
    const res = response(204);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
    await resolveWithMappls('x', 'k');
    expect(res.body.cancel).toHaveBeenCalled();
  });

  it('throws GeoConfigError on 401 and GeoQuotaError (not a refused key) on 403', async () => {
    const refused = response(401, {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(refused));
    await expect(resolveWithMappls('x', 'k')).rejects.toBeInstanceOf(GeoConfigError);
    expect(refused.body.cancel).toHaveBeenCalled();
    const limited = response(403, {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(limited));
    const err = await resolveWithMappls('x', 'k').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GeoQuotaError);
    expect(err).not.toBeInstanceOf(GeoConfigError);
    expect(limited.body.cancel).toHaveBeenCalled();
  });

  it('throws GeoConfigError when the key is refused, and cancels the body', async () => {
    const res = response(400, { error: 'Invalid Token' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
    await expect(resolveWithMappls('x', 'k')).rejects.toBeInstanceOf(GeoConfigError);
    expect(res.body.cancel).toHaveBeenCalled();
  });

  it('throws a plain error on a 400 that does not mention the token', async () => {
    const res = response(400, { error: 'Bad request' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
    const err = await resolveWithMappls('x', 'k').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GeoConfigError);
    expect(res.body.cancel).toHaveBeenCalled();
  });

  it('throws a plain error on a server error, so it is retried', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(503)));
    const err = await resolveWithMappls('x', 'k').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GeoConfigError);
  });
});

describe('placeWithMappls', () => {
  it('returns the point of an eLoc', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response(200, { eloc: 'JX73JJ', latitude: 28.5445, longitude: 77.2677 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await placeWithMappls('JX73JJ', 'k')).toEqual({ lat: 28.5445, lng: 77.2677 });
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      'https://place.mappls.com/O2O/entity/place-details/JX73JJ?',
    );
  });

  it('is null for an unknown or invalid eLoc', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(204)));
    expect(await placeWithMappls('ZZZZZ9', 'k')).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(400, { message: 'Invalid eloc' })));
    expect(await placeWithMappls('abc', 'k')).toBeNull();
  });

  it('cancels the unread body of a 204, 400 or 404', async () => {
    for (const status of [204, 400, 404]) {
      const res = response(status, { message: 'Invalid eloc' });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
      await placeWithMappls('abc', 'k');
      expect(res.body.cancel).toHaveBeenCalled();
    }
  });

  it('throws on a 400 that does not name the eLoc, and cancels the body', async () => {
    for (const body of [{ message: 'Bad request' }, null]) {
      const res = response(400, body);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
      const err = await placeWithMappls('JX73JJ', 'k').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(GeoConfigError);
      expect(res.body.cancel).toHaveBeenCalled();
    }
  });

  it('tolerates a failing body cancel', async () => {
    const res = response(204);
    res.body.cancel.mockRejectedValue(new Error('locked'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
    expect(await placeWithMappls('abc', 'k')).toBeNull();
  });

  it('throws GeoConfigError when coordinates are restricted', () => {
    expect(() => parseMapplsPlaceDetails({ eloc: 'JX73JJ', latitude: 'RESTRICTED' })).toThrow(
      GeoConfigError,
    );
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

const resolvePlaceForCreate = vi.fn();
vi.mock('../geo_resolver', () => ({
  resolvePlaceForCreate: (q: string) => resolvePlaceForCreate(q),
}));

import { geocodeLocationsFromState } from '../resolve_locations_for_create';

const privateSchema = {
  properties: { address: { type: 'string', location: 'primary', private: true } },
};

describe('geocodeLocationsFromState — private field', () => {
  beforeEach(() => resolvePlaceForCreate.mockReset());

  it('returns the exact geocoded point (no city centroid)', async () => {
    resolvePlaceForCreate.mockResolvedValue({
      kind: 'found',
      place: { point: { lat: 12.9716, lng: 77.5946 }, label: 'x', precision: 'locality' },
    });
    const out = await geocodeLocationsFromState(privateSchema, { address: '12 MG Road, Bengaluru' });
    expect(out).toEqual([{ lat: 12.9716, lng: 77.5946 }]);
    expect(resolvePlaceForCreate).toHaveBeenCalledTimes(1);
  });

  it('logs a misconfigured geocoder as an error and creates without coordinates', async () => {
    resolvePlaceForCreate.mockResolvedValue({ kind: 'unavailable', reason: 'config_error' });
    const log = { warn: vi.fn(), error: vi.fn() };
    const out = await geocodeLocationsFromState(
      privateSchema,
      { address: '12 MG Road, Bengaluru' },
      log,
    );
    expect(out).toEqual([]);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it.each(['provider_error', 'timeout'])(
    'warns with the error when the geocoder is unavailable (%s)',
    async (reason) => {
      const cause = { error: 'mappls geocode http 503', error_type: 'Error' };
      resolvePlaceForCreate.mockResolvedValue({ kind: 'unavailable', reason, cause });
      const log = { warn: vi.fn(), error: vi.fn() };
      const out = await geocodeLocationsFromState(privateSchema, { address: '12 MG Road, Bengaluru' }, log);
      expect(out).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failure', reason, ...cause }),
        'geocoder unavailable; item created without coordinates',
      );
      expect(log.error).not.toHaveBeenCalled();
    },
  );

  it('does not log a not-found address', async () => {
    resolvePlaceForCreate.mockResolvedValue({ kind: 'not_found' });
    const log = { warn: vi.fn(), error: vi.fn() };
    await geocodeLocationsFromState(privateSchema, { address: '12 MG Road, Bengaluru' }, log);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('warns when the item-creation budget is spent', async () => {
    resolvePlaceForCreate.mockResolvedValue({ kind: 'unavailable', reason: 'spend_cap' });
    const log = { warn: vi.fn(), error: vi.fn() };
    await geocodeLocationsFromState(privateSchema, { address: '12 MG Road, Bengaluru' }, log);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('geocodeLocationsFromState — multiple field', () => {
  beforeEach(() => resolvePlaceForCreate.mockReset());

  it('resolves one query at a time, in order', async () => {
    const schema = { properties: { areas: { type: 'array', location: 'primary' } } };
    let inFlight = 0;
    let maxInFlight = 0;
    resolvePlaceForCreate.mockImplementation(async (q: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return q === 'B'
        ? { kind: 'not_found' }
        : { kind: 'found', place: { point: { lat: 1, lng: q === 'A' ? 1 : 3 }, label: q, precision: 'city' } };
    });
    const out = await geocodeLocationsFromState(schema, { areas: ['A', 'B', 'C'] });
    expect(maxInFlight).toBe(1);
    expect(resolvePlaceForCreate.mock.calls.map((c) => c[0])).toEqual(['A', 'B', 'C']);
    expect(out).toEqual([
      { lat: 1, lng: 1, label: 'A' },
      { lat: 1, lng: 3, label: 'C' },
    ]);
  });
});

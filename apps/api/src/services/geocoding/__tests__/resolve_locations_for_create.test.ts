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

  it('warns when the item-creation budget is spent', async () => {
    resolvePlaceForCreate.mockResolvedValue({ kind: 'unavailable', reason: 'spend_cap' });
    const log = { warn: vi.fn(), error: vi.fn() };
    await geocodeLocationsFromState(privateSchema, { address: '12 MG Road, Bengaluru' }, log);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

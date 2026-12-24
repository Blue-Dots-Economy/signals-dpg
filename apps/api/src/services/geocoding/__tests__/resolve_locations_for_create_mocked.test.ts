import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * resolve_locations_for_create with its network config, geocoder and schema
 * helpers mocked, so each branch runs without a database.
 */

const {
  getNetworkConfigById,
  resolveCoordinates,
  parseLocationFields,
  buildLocationQueries,
  getDomainItemSchema,
} = vi.hoisted(() => ({
  getNetworkConfigById: vi.fn(async (_id: string): Promise<unknown> => null),
  resolveCoordinates: vi.fn(async (_query: string): Promise<unknown> => null),
  parseLocationFields: vi.fn((_schema: unknown): unknown => ({
    primary: null,
    secondary: [],
  })),
  buildLocationQueries: vi.fn(
    (_state: unknown, _primary: unknown): Array<{ query: string; label?: string }> => [],
  ),
  getDomainItemSchema: vi.fn(
    (_cfg: unknown, _domain: string, _type: string): unknown => null,
  ),
}));

vi.mock('@dpg/schemas', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getDomainItemSchema: (...a: any[]) => getDomainItemSchema(a[0], a[1], a[2]),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parseLocationFields: (...a: any[]) => parseLocationFields(a[0]),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildLocationQueries: (...a: any[]) => buildLocationQueries(a[0], a[1]),
}));

vi.mock('@/network_configs', () => ({
  getNetworkConfigById: (id: string) => getNetworkConfigById(id),
}));

vi.mock('@/services/geocoding/geo_resolver', () => ({
  resolveCoordinates: (q: string) => resolveCoordinates(q),
  resolvePlaceForCreate: async (q: string) => {
    const point = await resolveCoordinates(q);
    return point
      ? { kind: 'found', place: { point, label: q, precision: 'locality' } }
      : { kind: 'not_found' };
  },
}));

import {
  resolveLocationsForCreate,
  geocodeLocationsFromState,
} from '@/services/geocoding/resolve_locations_for_create';

const log = { error: vi.fn(), warn: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  getNetworkConfigById.mockImplementation(async () => null);
  resolveCoordinates.mockImplementation(async () => null);
  parseLocationFields.mockImplementation(() => ({ primary: null, secondary: [] }));
  buildLocationQueries.mockImplementation(() => []);
  getDomainItemSchema.mockImplementation(() => null);
});

// ===========================================================================
// resolve_locations_for_create
// ===========================================================================
describe('resolveLocationsForCreate', () => {
  const args = {
    item_network: 'blue_dot',
    item_domain: 'student',
    item_type: 'profile_1.0',
    item_state: { address: 'Bengaluru' },
  };

  it('uses caller-provided coordinates as-is and never geocodes over them', async () => {
    const provided = [{ lat: 1, lng: 2, label: 'home' }];

    const out = await resolveLocationsForCreate({ ...args, provided });

    expect(out).toBe(provided);
    expect(getNetworkConfigById).not.toHaveBeenCalled();
    expect(resolveCoordinates).not.toHaveBeenCalled();
  });

  it('geocodes when provided is an empty array', async () => {
    getNetworkConfigById.mockImplementation(async () => ({ id: 'blue_dot' }));
    getDomainItemSchema.mockImplementation(() => ({ properties: {} }));
    buildLocationQueries.mockImplementation(() => [{ query: 'Bengaluru' }]);
    resolveCoordinates.mockImplementation(async () => ({ lat: 12.9, lng: 77.6 }));

    const out = await resolveLocationsForCreate({ ...args, provided: [] });

    expect(out).toEqual([{ lat: 12.9, lng: 77.6 }]);
    expect(getDomainItemSchema).toHaveBeenCalledWith(
      { id: 'blue_dot' },
      'student',
      'profile_1.0',
    );
  });

  it('returns [] when the domain has no item schema', async () => {
    getNetworkConfigById.mockImplementation(async () => ({ id: 'blue_dot' }));
    getDomainItemSchema.mockImplementation(() => null);

    const out = await resolveLocationsForCreate(args);

    expect(out).toEqual([]);
    expect(parseLocationFields).not.toHaveBeenCalled();
  });

  it('is best-effort: a network-config failure returns [] and warns', async () => {
    const warn = vi.fn((_obj: unknown, _msg: string) => {});
    getNetworkConfigById.mockImplementation(async () => {
      throw new Error('config unreachable');
    });

    const out = await resolveLocationsForCreate({ ...args, log: { warn } });

    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toBe(
      'backend geocoding failed; creating item without coordinates',
    );
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      item_network: 'blue_dot',
      item_domain: 'student',
    });
  });

  it('survives a config failure with no logger attached', async () => {
    getNetworkConfigById.mockImplementation(async () => {
      throw new Error('config unreachable');
    });

    await expect(resolveLocationsForCreate(args)).resolves.toEqual([]);
  });
});

describe('geocodeLocationsFromState', () => {
  const schema = { properties: { address: { location: 'primary' } } };

  it('attaches a label only when the query carries one and drops unresolved queries', async () => {
    parseLocationFields.mockImplementation(() => ({
      primary: { field: 'address', cardinality: 'multiple' },
      secondary: [],
    }));
    buildLocationQueries.mockImplementation(() => [
      { query: 'Bengaluru', label: 'Bengaluru' },
      { query: 'Nowhere' },
      { query: 'Pune' },
    ]);
    resolveCoordinates.mockImplementation(async (q: string) =>
      q === 'Nowhere' ? null : { lat: q.length, lng: 1 },
    );

    const out = await geocodeLocationsFromState(schema, { address: ['Bengaluru', 'Pune'] });

    expect(out).toEqual([
      { lat: 9, lng: 1, label: 'Bengaluru' },
      { lat: 4, lng: 1 },
    ]);
    expect(resolveCoordinates).toHaveBeenCalledTimes(3);
  });

  it('returns [] when the schema declares no primary location field', async () => {
    buildLocationQueries.mockImplementation(() => []);

    const out = await geocodeLocationsFromState({ properties: {} }, {});

    expect(out).toEqual([]);
    expect(resolveCoordinates).not.toHaveBeenCalled();
  });

  it('warns and returns [] when the geocoder throws', async () => {
    const warn = vi.fn((_obj: unknown, _msg: string) => {});
    buildLocationQueries.mockImplementation(() => [{ query: 'Bengaluru' }]);
    resolveCoordinates.mockImplementation(async () => {
      throw new Error('geocoder down');
    });

    const out = await geocodeLocationsFromState(schema, { address: 'Bengaluru' }, { warn });

    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ err: expect.any(Error) }, 'geocoding failed');
  });

  it('warns and returns [] when field parsing throws', async () => {
    const warn = vi.fn((_obj: unknown, _msg: string) => {});
    parseLocationFields.mockImplementation(() => {
      throw new Error('bad schema');
    });

    const out = await geocodeLocationsFromState(schema, {}, { warn });

    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledWith({ err: expect.any(Error) }, 'geocoding failed');
  });
});

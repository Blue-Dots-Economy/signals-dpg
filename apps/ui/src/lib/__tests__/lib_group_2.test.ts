import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RJSFSchema } from '@rjsf/utils';
import type { DotNetworkDomain } from '@/engine/types';

import {
  getEnumFilterFields,
  getEnumFilterFieldsForDomains,
  humanizeKey,
  itemPassesEnumFilters,
  type EnumFilterField,
} from '../enum-filters';
import { createPhotonProvider, parsePhotonFeatures } from '../geo/photon';
import {
  clearMatchScoreCache,
  generateCacheKey,
  getCachedMatchScore,
  setCachedMatchScore,
} from '@/utils/match-score-cache';
import type { MatchScoreResult } from '../match-score-api';

// ────────────────────────────────────────────────────────────────────────────
// Shared mock plumbing for the axios-backed `network-api`. It builds its client
// at MODULE LOAD time via `createApiClient()`, so each test re-imports the module under a fresh
// `../api-client` mock (same pattern as network-api.test.ts). The factories
// below are lazy (`vi.doMock`, not `vi.mock`) so closing over the local mock
// fns is safe — nothing is hoisted above them.
// ────────────────────────────────────────────────────────────────────────────

type GetMock = ReturnType<typeof makeGet>;

function makeGet() {
  return vi.fn<
    (
      url: string,
      config?: {
        params?: URLSearchParams | Record<string, unknown>;
        signal?: AbortSignal;
        headers?: Record<string, string>;
      },
    ) => Promise<{ status?: number; data: unknown }>
  >();
}

function makePost() {
  return vi.fn<
    (
      url: string,
      body?: unknown,
      config?: { signal?: AbortSignal },
    ) => Promise<{ status?: number; data: unknown }>
  >();
}

async function loadNetworkApi() {
  vi.resetModules();
  const get = makeGet();
  const post = makePost();
  vi.doMock('../api-client', () => ({
    createApiClient: () => ({ get, post }),
  }));
  const mod = await import('../network-api');
  return { mod, get, post };
}

function paramsOf(get: GetMock, call = 0): URLSearchParams {
  const params = get.mock.calls[call]?.[1]?.params;
  if (!(params instanceof URLSearchParams)) {
    throw new Error('expected URLSearchParams in the request config');
  }
  return params;
}

describe('network-api — fetch limits resolved from build/deploy env', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses the VITE override when it parses to a positive number', async () => {
    vi.stubEnv('VITE_PROFILE_FETCH_LIMIT', '500');
    vi.stubEnv('VITE_PROFILE_PAGE_SIZE', '25');
    vi.stubEnv('VITE_MAP_FETCH_LIMIT', '2000');
    const { mod } = await loadNetworkApi();

    expect(mod.resolveProfileFetchLimit()).toBe(500);
    expect(mod.resolveProfilePageSize()).toBe(25);
    expect(mod.resolveMapFetchLimit()).toBe(2000);
    // The module-load-time constants pick up the same override.
    expect(mod.PROFILE_FETCH_LIMIT).toBe(500);
    expect(mod.PROFILE_PAGE_SIZE).toBe(25);
    expect(mod.MAP_FETCH_LIMIT).toBe(2000);
  });

  it('falls back to the defaults when unset, empty, non-numeric, zero or negative', async () => {
    vi.stubEnv('VITE_PROFILE_FETCH_LIMIT', undefined);
    vi.stubEnv('VITE_PROFILE_PAGE_SIZE', '');
    vi.stubEnv('VITE_MAP_FETCH_LIMIT', 'lots');
    const { mod } = await loadNetworkApi();

    expect(mod.resolveProfileFetchLimit()).toBe(1000);
    expect(mod.resolveProfilePageSize()).toBe(50);
    expect(mod.resolveMapFetchLimit()).toBe(25000);

    vi.stubEnv('VITE_PROFILE_FETCH_LIMIT', '0');
    expect(mod.resolveProfileFetchLimit()).toBe(1000);
    vi.stubEnv('VITE_PROFILE_FETCH_LIMIT', '-5');
    expect(mod.resolveProfileFetchLimit()).toBe(1000);
    vi.stubEnv('VITE_PROFILE_PAGE_SIZE', '-1');
    expect(mod.resolveProfilePageSize()).toBe(50);
    vi.stubEnv('VITE_MAP_FETCH_LIMIT', '0');
    expect(mod.resolveMapFetchLimit()).toBe(25000);
  });
});

describe('fetchNetworkItems', () => {
  it('serializes every supported filter into the /network/item/fetch query string', async () => {
    const { mod, get } = await loadNetworkApi();
    get.mockResolvedValue({ data: { meta: { total: 0 }, items: [] } });
    const controller = new AbortController();

    await mod.fetchNetworkItems(
      {
        item_network: 'blue_dot',
        item_domain: 'seeker',
        item_type: 'profile_1.0',
        item_id: 'item-1',
        item_instance_url: 'https://peer.example',
        item_schema_url: 'https://schemas.example/profile_1.0.json',
        limit: 10,
        offset: 20,
        item_latitude: 12.97,
        item_longitude: 77.59,
        radius_meters: 5000,
        cache_ttl_seconds: 90,
      },
      controller.signal,
    );

    expect(get.mock.calls[0][0]).toBe('/api/v1/network/item/fetch');
    expect(get.mock.calls[0][1]?.signal).toBe(controller.signal);
    const params = paramsOf(get);
    expect(Object.fromEntries(params.entries())).toEqual({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      item_type: 'profile_1.0',
      item_id: 'item-1',
      item_instance_url: 'https://peer.example',
      item_schema_url: 'https://schemas.example/profile_1.0.json',
      limit: '10',
      offset: '20',
      item_latitude: '12.97',
      item_longitude: '77.59',
      radius_meters: '5000',
      cache_ttl_seconds: '90',
    });
  });

  it('sends only network+domain when no optional filter is supplied (a blank item_type is dropped), and returns response.data', async () => {
    const { mod, get } = await loadNetworkApi();
    const payload = { meta: { total: 1 }, items: [{ item_id: 'x' }] };
    get.mockResolvedValue({ data: payload });

    const result = await mod.fetchNetworkItems({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      item_type: '',
    });

    expect(paramsOf(get).toString()).toBe('item_network=blue_dot&item_domain=seeker');
    expect(result).toBe(payload);
  });

  it('keeps a zero offset and a zero radius rather than dropping them as falsy', async () => {
    const { mod, get } = await loadNetworkApi();
    get.mockResolvedValue({ data: { meta: {}, items: [] } });

    await mod.fetchNetworkItems({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      item_type: 'profile_1.0',
      offset: 0,
      radius_meters: 0,
      cache_ttl_seconds: 0,
    });

    const params = paramsOf(get);
    expect(params.get('item_type')).toBe('profile_1.0');
    expect(params.get('offset')).toBe('0');
    expect(params.get('radius_meters')).toBe('0');
    expect(params.get('cache_ttl_seconds')).toBe('0');
  });
});

describe('fetchNetworkMarkers', () => {
  it('sends bbox corners and a free-text q to /network/item/markers', async () => {
    const { mod, get } = await loadNetworkApi();
    get.mockResolvedValue({
      data: { meta: { total: 0, limit: 25000, offset: 0, partial: false, unavailable_instances: [] }, markers: [] },
    });

    await mod.fetchNetworkMarkers({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      item_type: 'profile_1.0',
      min_lat: 12,
      min_lng: 77,
      max_lat: 13,
      max_lng: 78,
      q: 'welder',
      limit: 500,
      offset: 0,
      cache_ttl_seconds: 30,
    });

    expect(get.mock.calls[0][0]).toBe('/api/v1/network/item/markers');
    expect(Object.fromEntries(paramsOf(get).entries())).toEqual({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      item_type: 'profile_1.0',
      min_lat: '12',
      min_lng: '77',
      max_lat: '13',
      max_lng: '78',
      q: 'welder',
      limit: '500',
      offset: '0',
      cache_ttl_seconds: '30',
    });
  });

  it('sends exchange_scope when set', async () => {
    const { mod, get } = await loadNetworkApi();
    get.mockResolvedValue({ data: { meta: {}, markers: [] } });

    await mod.fetchNetworkMarkers({ item_network: 'blue_dot', item_domain: 'provider', exchange_scope: 'other' });

    expect(paramsOf(get).get('exchange_scope')).toBe('other');
  });

  it('sends the radius triple on the distance path', async () => {
    const { mod, get } = await loadNetworkApi();
    get.mockResolvedValue({ data: { meta: {}, markers: [] } });

    await mod.fetchNetworkMarkers({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      item_latitude: 12.9,
      item_longitude: 77.6,
      radius_meters: 25000,
    });

    const params = paramsOf(get);
    expect(params.get('item_latitude')).toBe('12.9');
    expect(params.get('item_longitude')).toBe('77.6');
    expect(params.get('radius_meters')).toBe('25000');
    expect(params.has('min_lat')).toBe(false);
  });

  it('serializes a multi-select facet as REPEATED bracket keys, not one comma-joined value (#203 Task 7)', async () => {
    const { mod, get } = await loadNetworkApi();
    get.mockResolvedValue({ data: { meta: {}, markers: [] } });

    await mod.fetchNetworkMarkers({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      item_state: { gender: ['female', 'male'], work_experience: 'fresher' },
    });

    const params = paramsOf(get);
    expect(params.getAll('item_state[gender]')).toEqual(['female', 'male']);
    expect(params.toString()).not.toContain('female%2Cmale');
    // A scalar facet stays a single param (pre-#203 containment filter).
    expect(params.getAll('item_state[work_experience]')).toEqual(['fresher']);
  });

  it('omits q when it is an empty string, and returns the markers envelope', async () => {
    const { mod, get } = await loadNetworkApi();
    const payload = {
      meta: { total: 2, limit: 100, offset: 0, partial: true, unavailable_instances: ['https://down.example'] },
      markers: [{ item_id: 'm1', item_domain: 'seeker', item_instance_url: null, item_locations: [] }],
    };
    get.mockResolvedValue({ data: payload });

    const result = await mod.fetchNetworkMarkers({
      item_network: 'blue_dot',
      item_domain: 'seeker',
      q: '',
    });

    expect(paramsOf(get).has('q')).toBe(false);
    expect(result).toBe(payload);
  });
});

describe('fetchSchemaEntries / networkConfigsIn / fetchNetworkConfig', () => {
  it('fetches every entry unfiltered, and networkConfigsIn keeps only the network_config schemas', async () => {
    const { mod, get } = await loadNetworkApi();
    const blueDot = { id: 'blue_dot', domains: [] };
    const yellowDot = { id: 'yellow_dot', domains: [] };
    const data = [
      { cache_key: 'a', kind: 'domain_item_schema', network: 'blue_dot', schema: { id: 'not-a-network' } },
      { cache_key: 'b', kind: 'network_config', network: 'blue_dot', schema: blueDot },
      { cache_key: 'c', kind: 'consent_config', network: 'blue_dot', schema: { id: 'consent' } },
      { cache_key: 'd', kind: 'network_config', network: 'yellow_dot', schema: yellowDot },
    ];
    get.mockResolvedValue({ data });

    const entries = await mod.fetchSchemaEntries();

    expect(get.mock.calls[0]).toEqual(['/api/v1/network/schemas']);
    expect(entries).toEqual(data);
    expect(mod.networkConfigsIn(entries)).toEqual([blueDot, yellowDot]);
  });

  it('fetches one network by id, passing it as the `network` query param', async () => {
    const { mod, get } = await loadNetworkApi();
    const blueDot = { id: 'blue_dot', domains: [] };
    get.mockResolvedValue({
      data: [
        { cache_key: 'x', kind: 'item_schema_url', schema: { id: 'other' } },
        { cache_key: 'y', kind: 'network_config', network: 'blue_dot', schema: blueDot },
      ],
    });

    const config = await mod.fetchNetworkConfig('blue_dot');

    expect(get.mock.calls[0][1]?.params).toEqual({ network: 'blue_dot' });
    expect(config).toEqual(blueDot);
  });

  it('throws a named "not found" error when the response carries no network_config entry', async () => {
    const { mod, get } = await loadNetworkApi();
    get.mockResolvedValue({ data: [{ cache_key: 'x', kind: 'consent_config', schema: {} }] });

    await expect(mod.fetchNetworkConfig('green_dot')).rejects.toThrow(
      'Network "green_dot" not found',
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────
// enum-filters
// ────────────────────────────────────────────────────────────────────────────

describe('humanizeKey', () => {
  it('title-cases snake_case and camelCase keys', () => {
    expect(humanizeKey('looking_for')).toBe('Looking For');
    expect(humanizeKey('providerCategory')).toBe('Provider Category');
    expect(humanizeKey('nature_of_jobType')).toBe('Nature Of Job Type');
    expect(humanizeKey('gender')).toBe('Gender');
    expect(humanizeKey('')).toBe('');
  });
});

describe('getEnumFilterFields — label, option and shape handling', () => {
  it('prefers a non-blank schema title and falls back to the humanized key otherwise', () => {
    const schema = {
      type: 'object',
      properties: {
        work_experience: { type: 'string', title: '  Experience  ', enum: ['fresher'] },
        nature_of_job: { type: 'array', title: '   ', items: { enum: ['full_time'] } },
        preferred_language: { type: 'string', enum: ['en'] },
      },
    } as unknown as RJSFSchema;

    const byKey = new Map(getEnumFilterFields([schema]).map((f) => [f.key, f]));
    expect(byKey.get('work_experience')?.label).toBe('Experience');
    expect(byKey.get('nature_of_job')?.label).toBe('Nature Of Job');
    expect(byKey.get('preferred_language')?.label).toBe('Preferred Language');
    expect(byKey.get('nature_of_job')?.isArray).toBe(true);
    expect(byKey.get('work_experience')?.isArray).toBe(false);
  });

  it('stringifies numeric enum values and drops non-scalar ones', () => {
    const schema = {
      type: 'object',
      properties: {
        rating: { type: 'number', enum: [1, 2, 3] },
        weird: { type: 'string', enum: [null, true, { a: 1 }] },
      },
    } as unknown as RJSFSchema;

    const fields = getEnumFilterFields([schema]);
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ key: 'rating', options: ['1', '2', '3'], isArray: false });
  });

  it('ignores schemas and properties that cannot yield options', () => {
    const noProperties = { type: 'object' } as RJSFSchema;
    const unusable = {
      type: 'object',
      properties: {
        // boolean property (additionalProperties style)
        anything: true,
        empty_enum: { type: 'string', enum: [] },
        plain_string: { type: 'string' },
        // tuple `items` is an array, not an object → ignored
        tuple: { type: 'array', items: [{ enum: ['a'] }] },
        array_no_enum: { type: 'array', items: { type: 'string' } },
        array_empty_enum: { type: 'array', items: { enum: [] } },
        array_nonscalar_enum: { type: 'array', items: { enum: [{ a: 1 }] } },
      },
    } as unknown as RJSFSchema;

    expect(getEnumFilterFields([noProperties])).toEqual([]);
    expect(getEnumFilterFields([unusable])).toEqual([]);
    expect(getEnumFilterFields([])).toEqual([]);
  });

  it('unions options across schemas, keeping first-seen label, order and isArray', () => {
    const first = {
      type: 'object',
      properties: { city: { type: 'string', title: 'City', enum: ['blr', 'del'] } },
    } as unknown as RJSFSchema;
    const second = {
      type: 'object',
      properties: {
        city: { type: 'array', title: 'Cities', items: { enum: ['del', 'mum'] } },
        gender: { type: 'string', enum: ['female'] },
      },
    } as unknown as RJSFSchema;

    const fields = getEnumFilterFields([first, second]);
    expect(fields.map((f) => f.key)).toEqual(['city', 'gender']);
    const city = fields[0];
    expect(city.label).toBe('City');
    expect(city.isArray).toBe(false);
    expect(city.options).toEqual(['blr', 'del', 'mum']);
  });
});

describe('getEnumFilterFieldsForDomains — schema sources', () => {
  it('reads default_item_schemas.profile for a domain with no item_schemas map (backwards-compat)', () => {
    const legacy = {
      id: 'seeker',
      description: 'seeker',
      default_item_schemas: {
        profile: {
          type: 'object',
          properties: { gender: { type: 'string', enum: ['female', 'male'] } },
        } as unknown as RJSFSchema,
      },
    } as DotNetworkDomain;

    expect(getEnumFilterFieldsForDomains([legacy]).map((f) => f.key)).toEqual(['gender']);
  });

  it('unions item_schemas and default_item_schemas.profile for the same domain', () => {
    const domain = {
      id: 'seeker',
      description: 'seeker',
      item_schemas: {
        'profile_1.0': {
          type: 'object',
          properties: { gender: { type: 'string', enum: ['female'] } },
        } as unknown as RJSFSchema,
      },
      default_item_schemas: {
        profile: {
          type: 'object',
          properties: {
            gender: { type: 'string', enum: ['male'] },
            city: { type: 'string', enum: ['blr'] },
          },
        } as unknown as RJSFSchema,
      },
    } as DotNetworkDomain;

    const fields = getEnumFilterFieldsForDomains([domain]);
    expect(fields.map((f) => f.key)).toEqual(['gender', 'city']);
    expect(fields[0].options).toEqual(['female', 'male']);
  });

  it('returns nothing for a domain that declares no schemas at all', () => {
    const bare = { id: 'seeker', description: 'seeker' } as DotNetworkDomain;
    expect(getEnumFilterFieldsForDomains([bare])).toEqual([]);
  });
});

describe('itemPassesEnumFilters', () => {
  const enumFields: EnumFilterField[] = [
    { key: 'gender', label: 'Gender', options: ['female', 'male'], isArray: false },
    { key: 'nature_of_job', label: 'Nature Of Job', options: ['full_time', 'part_time'], isArray: true },
  ];

  it('passes an item with no active selections', () => {
    expect(itemPassesEnumFilters({ gender: 'female' }, {}, enumFields)).toBe(true);
    expect(itemPassesEnumFilters({ gender: 'female' }, { gender: [] }, enumFields)).toBe(true);
  });

  it('ANDs across fields and ORs within one field', () => {
    const data = { gender: 'female', nature_of_job: ['part_time', 'contract'] };
    expect(
      itemPassesEnumFilters(data, { gender: ['female', 'male'], nature_of_job: ['part_time'] }, enumFields),
    ).toBe(true);
    // Fails the second field → whole item fails.
    expect(
      itemPassesEnumFilters(data, { gender: ['female'], nature_of_job: ['full_time'] }, enumFields),
    ).toBe(false);
    expect(itemPassesEnumFilters(data, { gender: ['male'] }, enumFields)).toBe(false);
  });

  it('passes an item that simply does not declare the filtered field (domain-safe)', () => {
    expect(itemPassesEnumFilters({ gender: 'female' }, { nature_of_job: ['full_time'] }, enumFields)).toBe(true);
  });

  it('treats a scalar stored in an array-typed field as a one-element array', () => {
    expect(itemPassesEnumFilters({ nature_of_job: 'full_time' }, { nature_of_job: ['full_time'] }, enumFields)).toBe(true);
    expect(itemPassesEnumFilters({ nature_of_job: 'full_time' }, { nature_of_job: ['part_time'] }, enumFields)).toBe(false);
  });

  it('compares array members as strings, so numeric values still match', () => {
    const numeric: EnumFilterField[] = [{ key: 'grades', label: 'Grades', options: ['1', '2'], isArray: true }];
    expect(itemPassesEnumFilters({ grades: [2, 3] }, { grades: ['2'] }, numeric)).toBe(true);
    expect(itemPassesEnumFilters({ grades: [3] }, { grades: ['2'] }, numeric)).toBe(false);
  });

  it('normalizes a null/undefined single value to the empty string (never an accidental match)', () => {
    expect(itemPassesEnumFilters({ gender: null }, { gender: ['female'] }, enumFields)).toBe(false);
    expect(itemPassesEnumFilters({ gender: undefined }, { gender: [''] }, enumFields)).toBe(true);
    expect(itemPassesEnumFilters({ gender: 3 }, { gender: ['3'] }, enumFields)).toBe(true);
  });

  it('infers array-ness from the item value when the field has no metadata', () => {
    expect(itemPassesEnumFilters({ skills: ['welding', 'wiring'] }, { skills: ['wiring'] }, [])).toBe(true);
    expect(itemPassesEnumFilters({ skills: ['welding'] }, { skills: ['wiring'] }, [])).toBe(false);
    expect(itemPassesEnumFilters({ skills: 'wiring' }, { skills: ['wiring'] }, [])).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// geo/photon
// ────────────────────────────────────────────────────────────────────────────

describe('parsePhotonFeatures', () => {
  it('builds a comma-joined label from name/city/state/postcode/country and keeps components', () => {
    const suggestions = parsePhotonFeatures({
      features: [
        {
          geometry: { coordinates: [77.59, 12.97] },
          properties: {
            name: 'Indiranagar',
            city: 'Bengaluru',
            state: 'Karnataka',
            postcode: '560038',
            country: 'India',
          },
        },
      ],
    });

    expect(suggestions).toEqual([
      {
        label: 'Indiranagar, Bengaluru, Karnataka, 560038, India',
        lat: 12.97,
        lng: 77.59,
        components: {
          locality: 'Indiranagar',
          city: 'Bengaluru',
          state: 'Karnataka',
          postcode: '560038',
          country: 'India',
        },
      },
    ]);
  });

  it('skips blank and missing label parts instead of emitting empty segments', () => {
    const [suggestion] = parsePhotonFeatures({
      features: [
        {
          geometry: { coordinates: [77.6, 12.9] },
          properties: { name: '   ', city: 'Bengaluru', country: 'India' },
        },
      ],
    });

    expect(suggestion.label).toBe('Bengaluru, India');
    // The blank `name` is dropped from the LABEL but still carried verbatim in
    // `components.locality` — parsing never rewrites the raw property values.
    expect(suggestion.components).toEqual({
      locality: '   ',
      city: 'Bengaluru',
      state: undefined,
      postcode: undefined,
      country: 'India',
    });
  });

  it('falls back to "lat, lng" when no property yields any label text', () => {
    expect(parsePhotonFeatures({ features: [{ geometry: { coordinates: [77.6, 12.9] } }] })).toEqual([
      { label: '12.9, 77.6', lat: 12.9, lng: 77.6, components: {
        locality: undefined, city: undefined, state: undefined, postcode: undefined, country: undefined,
      } },
    ]);
  });

  it('drops features with missing, short or non-numeric coordinates', () => {
    expect(
      parsePhotonFeatures({
        features: [
          {},
          { geometry: {} },
          { geometry: { coordinates: [77.6] } },
          { geometry: { coordinates: [77.6, 12.9, 100] } },
          { geometry: { coordinates: ['77.6', 12.9] } },
          { geometry: { coordinates: [77.6, null] } },
        ],
      }),
    ).toEqual([]);
  });

  it('returns an empty array for a body with no features, and for null/garbage input', () => {
    expect(parsePhotonFeatures({})).toEqual([]);
    expect(parsePhotonFeatures(null)).toEqual([]);
    expect(parsePhotonFeatures(undefined)).toEqual([]);
    expect(parsePhotonFeatures('not json')).toEqual([]);
  });
});

describe('createPhotonProvider', () => {
  const fetchMock = vi.fn<(url: string, init?: { signal?: AbortSignal }) => Promise<Response>>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function okResponse(body: unknown): Response {
    return { ok: true, json: async () => body } as Response;
  }

  it('queries the default Photon host with an encoded query, limit 5, and the abort signal', async () => {
    fetchMock.mockResolvedValue(
      okResponse({ features: [{ geometry: { coordinates: [77.59, 12.97] }, properties: { city: 'Bengaluru' } }] }),
    );
    const controller = new AbortController();

    const results = await createPhotonProvider().suggest('  MG Road, Bengaluru  ', controller.signal);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://photon.komoot.io/api?q=MG%20Road%2C%20Bengaluru&limit=5',
    );
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(results).toEqual([
      {
        label: 'Bengaluru',
        lat: 12.97,
        lng: 77.59,
        components: {
          locality: undefined, city: 'Bengaluru', state: undefined, postcode: undefined, country: undefined,
        },
      },
    ]);
  });

  it('strips a single trailing slash from a custom base URL', async () => {
    fetchMock.mockResolvedValue(okResponse({ features: [] }));

    await createPhotonProvider('https://geo.internal/photon/').suggest('pune');

    expect(fetchMock.mock.calls[0][0]).toBe('https://geo.internal/photon/api?q=pune&limit=5');
  });

  it('returns [] without hitting the network for a blank query', async () => {
    expect(await createPhotonProvider().suggest('')).toEqual([]);
    expect(await createPhotonProvider().suggest('   ')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('degrades to [] on a non-ok response, a rejected fetch, and a malformed body', async () => {
    const provider = createPhotonProvider();

    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) } as Response);
    expect(await provider.suggest('pune')).toEqual([]);

    fetchMock.mockRejectedValueOnce(new Error('AbortError'));
    expect(await provider.suggest('pune')).toEqual([]);

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => {
        throw new Error('invalid json');
      },
    } as unknown as Response);
    expect(await provider.suggest('pune')).toEqual([]);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// utils/match-score-cache
// ────────────────────────────────────────────────────────────────────────────

describe('match-score-cache', () => {
  // #646 §5.2: 0-100 scale; §5.5 removed the `band` field.
  const score: MatchScoreResult = { provider: 'llm', score: 84 };

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('namespaces the key by version (v2 since #646 §5.2), local item and network item', () => {
    expect(generateCacheKey('local-1', 'net-2')).toBe('dpg:matchScore:v2:local-1:net-2');
  });

  it('round-trips a score under the versioned key', () => {
    setCachedMatchScore('local-1', 'net-2', score);

    const raw = localStorage.getItem('dpg:matchScore:v2:local-1:net-2');
    expect(raw).not.toBeNull();

    const cached = getCachedMatchScore('local-1', 'net-2');
    expect(cached?.score).toEqual(score);
    expect(cached?.localItemId).toBe('local-1');
    expect(cached?.networkItemId).toBe('net-2');
    expect(typeof cached?.timestamp).toBe('number');
  });

  it('returns null for a key that was never written', () => {
    expect(getCachedMatchScore('local-1', 'never-scored')).toBeNull();
  });

  it('evicts and returns null once an entry is older than the 24h TTL', () => {
    const key = generateCacheKey('local-1', 'net-2');
    localStorage.setItem(
      key,
      JSON.stringify({
        score,
        timestamp: Date.now() - (24 * 60 * 60 * 1000 + 1000),
        localItemId: 'local-1',
        networkItemId: 'net-2',
      }),
    );

    expect(getCachedMatchScore('local-1', 'net-2')).toBeNull();
    // Expired entry is actively removed, not just ignored.
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('keeps an entry that is just inside the TTL', () => {
    localStorage.setItem(
      generateCacheKey('local-1', 'net-2'),
      JSON.stringify({
        score,
        timestamp: Date.now() - (24 * 60 * 60 * 1000 - 5000),
        localItemId: 'local-1',
        networkItemId: 'net-2',
      }),
    );

    expect(getCachedMatchScore('local-1', 'net-2')?.score).toEqual(score);
  });

  it('returns null instead of throwing when the stored value is not JSON', () => {
    localStorage.setItem(generateCacheKey('local-1', 'net-2'), '{not json');
    expect(getCachedMatchScore('local-1', 'net-2')).toBeNull();
  });

  it('swallows storage failures on both read and write', () => {
    const getItem = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(getCachedMatchScore('local-1', 'net-2')).toBeNull();
    getItem.mockRestore();

    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => setCachedMatchScore('local-1', 'net-2', score)).not.toThrow();
    setItem.mockRestore();
  });

  it('clears exactly one entry when both ids are given', () => {
    setCachedMatchScore('local-1', 'net-a', score);
    setCachedMatchScore('local-1', 'net-b', score);

    clearMatchScoreCache('local-1', 'net-a');

    expect(getCachedMatchScore('local-1', 'net-a')).toBeNull();
    expect(getCachedMatchScore('local-1', 'net-b')).not.toBeNull();
  });

  it('clears every namespaced entry (and nothing else) when called with no ids', () => {
    setCachedMatchScore('local-1', 'net-a', score);
    setCachedMatchScore('local-1', 'net-b', score);
    setCachedMatchScore('local-2', 'net-a', score);
    localStorage.setItem('auth_token', 'keep-me');

    clearMatchScoreCache();

    expect(getCachedMatchScore('local-1', 'net-a')).toBeNull();
    expect(getCachedMatchScore('local-1', 'net-b')).toBeNull();
    expect(getCachedMatchScore('local-2', 'net-a')).toBeNull();
    expect(localStorage.getItem('auth_token')).toBe('keep-me');
  });

  it('clears only the FIRST matching entry when scoped to a local item — it removes keys while index-iterating localStorage (bug)', () => {
    setCachedMatchScore('local-1', 'net-a', score);
    setCachedMatchScore('local-1', 'net-b', score);
    setCachedMatchScore('local-2', 'net-a', score);

    clearMatchScoreCache('local-1');

    // Intended behaviour is "clear ALL entries for local-1"; because the loop
    // removes from localStorage while walking it by index, every entry after a
    // removed one is skipped, so net-b survives.
    expect(getCachedMatchScore('local-1', 'net-a')).toBeNull();
    expect(getCachedMatchScore('local-1', 'net-b')).not.toBeNull();
    // A second pass finishes the job — which is what makes the skip observable.
    clearMatchScoreCache('local-1');
    expect(getCachedMatchScore('local-1', 'net-b')).toBeNull();
    // Another local item's entry is never touched.
    expect(getCachedMatchScore('local-2', 'net-a')).not.toBeNull();
  });

  it('swallows storage failures while clearing', () => {
    setCachedMatchScore('local-1', 'net-a', score);
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(() => clearMatchScoreCache('local-1', 'net-a')).not.toThrow();
    expect(() => clearMatchScoreCache()).not.toThrow();
  });
});

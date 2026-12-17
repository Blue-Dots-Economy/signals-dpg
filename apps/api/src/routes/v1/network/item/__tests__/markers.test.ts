/**
 * #394 (map native text search) — unit test for `GET /network/item/markers`'s
 * `q` → server-resolved `text_search.fields` wiring.
 *
 * Mocks `getNetworkConfigById` and `fetchMarkersAcrossInstances` (no DB
 * required — the SQL match itself is covered by
 * `apps/api/src/utils/__tests__/text_search.integration.test.ts`) and asserts
 * that the handler:
 *   - resolves the non-private field allowlist for the given item_type via
 *     `resolveAllowedFacetFields` (reused from facet_guard.ts) and passes it
 *     as `filters.text_search.fields` — excluding any `private: true` field
 *     even though the client never supplies a field list at all;
 *   - unions non-private fields across every item_type declared for the
 *     domain when `item_type` is omitted from the request;
 *   - omits `text_search` entirely when `q` is not supplied.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyQs from 'fastify-qs';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

const NET = 'blue_dot';
const DOMAIN = 'seeker';
const ITEM_TYPE = 'profile_1.0';
const OTHER_ITEM_TYPE = 'profile_2.0';
// A network id `getNetworkConfigById` doesn't recognize (#394 review fix —
// fetch_local_markers_handler must not let this throw unhandled).
const UNKNOWN_NET = 'unknown_network';

const { servedMock } = vi.hoisted(() => ({ servedMock: vi.fn(() => true) }));
vi.mock('@/utils/served_domain_guard', () => ({
  isServedDomainBinding: () => servedMock(),
  replyForUnservedDomain: vi.fn(),
}));

vi.mock('@/network_configs', () => {
  const config = () => ({
      id: NET,
      domains: [
        {
          id: DOMAIN,
          item_schemas: {
            [ITEM_TYPE]: {
              type: 'object',
              properties: {
                city: { type: 'string' },
                skills: { type: 'array', items: { type: 'string' } },
                phone: { type: 'string', private: true },
              },
            },
            [OTHER_ITEM_TYPE]: {
              type: 'object',
              properties: {
                age: { type: 'number' },
                ssn: { type: 'string', private: true },
              },
            },
          },
        },
      ],
  });
  return {
    getNetworkConfigById: vi.fn(async (networkId: string) => {
      if (networkId === 'unknown_network') {
        throw new Error('Network config not found');
      }
      return config();
    }),
    getNetworkConfigs: vi.fn(async () => [config()]),
  };
});

const { fetchMarkersAcrossInstancesMock } = vi.hoisted(() => ({
  fetchMarkersAcrossInstancesMock: vi.fn(),
}));

vi.mock('@/utils/inter_instance_fetch', () => ({
  fetchMarkersAcrossInstances: fetchMarkersAcrossInstancesMock,
}));

const { fetchLocalMarkersMock, fetchLocalItemsMock } = vi.hoisted(() => ({
  fetchLocalMarkersMock: vi.fn(),
  fetchLocalItemsMock: vi.fn(),
}));

vi.mock('@/utils/item_fetch_runtime', () => ({
  fetchLocalMarkers: fetchLocalMarkersMock,
  fetchLocalItems: fetchLocalItemsMock,
}));

// signals-search is unset unless a test sets it.
const { searchCfg, searchSignalsMock } = vi.hoisted(() => ({
  searchCfg: {
    url: undefined as string | undefined,
    api_key: undefined as string | undefined,
    exchange_network_id: undefined as string | undefined,
  },
  searchSignalsMock: vi.fn(),
}));

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    apiConfig: { ...actual.apiConfig, markers_max_limit: 25000 },
    signalsSearchConfig: searchCfg,
  };
});

vi.mock('@/services/signals_search_client', () => ({ searchSignals: searchSignalsMock }));

const { isAdapterCallerMock } = vi.hoisted(() => ({ isAdapterCallerMock: vi.fn(async () => false) }));
vi.mock('@/utils/exchange_adapter_caller', () => ({ isExchangeAdapterCaller: isAdapterCallerMock }));

// Imported after mocks.
import { markers } from '../markers.js';
import { replyForUnservedDomain } from '@/utils/served_domain_guard';

function buildApp(): FastifyInstance {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.register(markers, { prefix: '/api/v1/network' });
  return app;
}

function query(extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    item_network: NET,
    item_domain: DOMAIN,
    ...extra,
  });
  return `/api/v1/network/item/markers?${params.toString()}`;
}

const EMPTY_RESULT = {
  meta: { total: 0, limit: 200, offset: 0, partial: false, unavailable_instances: [] },
  markers: [],
};

describe('GET /api/v1/network/item/markers — q → text_search.fields resolution (#394)', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    fetchMarkersAcrossInstancesMock.mockReset();
    fetchMarkersAcrossInstancesMock.mockResolvedValue(EMPTY_RESULT);
    app = buildApp();
  });

  it('resolves the non-private field allowlist for the given item_type, excluding the private field', async () => {
    const res = await app.inject({
      method: 'GET',
      url: query({ item_type: ITEM_TYPE, q: 'pune' }),
    });

    expect(res.statusCode).toBe(200);
    expect(fetchMarkersAcrossInstancesMock).toHaveBeenCalledTimes(1);
    const callArgs = fetchMarkersAcrossInstancesMock.mock.calls[0][0] as {
      filters: { text_search?: { q: string; fields: string[] } };
    };

    expect(callArgs.filters.text_search?.q).toBe('pune');
    expect(new Set(callArgs.filters.text_search?.fields)).toEqual(
      new Set(['city', 'skills'])
    );
    expect(callArgs.filters.text_search?.fields).not.toContain('phone');
  });

  it('unions non-private fields across every item_type when item_type is omitted', async () => {
    const res = await app.inject({
      method: 'GET',
      url: query({ q: 'pune' }), // no item_type
    });

    expect(res.statusCode).toBe(200);
    const callArgs = fetchMarkersAcrossInstancesMock.mock.calls[0][0] as {
      filters: { text_search?: { q: string; fields: string[] } };
    };

    expect(new Set(callArgs.filters.text_search?.fields)).toEqual(
      new Set(['city', 'skills', 'age'])
    );
    expect(callArgs.filters.text_search?.fields).not.toContain('phone');
    expect(callArgs.filters.text_search?.fields).not.toContain('ssn');
  });

  it('omits text_search entirely when q is not supplied', async () => {
    const res = await app.inject({
      method: 'GET',
      url: query({ item_type: ITEM_TYPE }),
    });

    expect(res.statusCode).toBe(200);
    const callArgs = fetchMarkersAcrossInstancesMock.mock.calls[0][0] as {
      filters: { text_search?: unknown };
    };
    expect(callArgs.filters.text_search).toBeUndefined();
  });

  it('rejects an empty/whitespace-only q at the schema layer (400, handler never reached)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: query({ item_type: ITEM_TYPE, q: '   ' }),
    });

    expect(res.statusCode).toBe(400);
    expect(fetchMarkersAcrossInstancesMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/network/item/markers_local — never throws (review fix)', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    app = buildApp();
  });

  it('replies a clean 500 {error,message} for an unknown/unconfigured item_network instead of an unhandled throw', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/network/item/markers_local',
      payload: {
        item_network: UNKNOWN_NET,
        item_domain: DOMAIN,
        limit: 20,
        offset: 0,
        q: 'pune',
      },
    });

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch local markers',
    });
  });
});

describe('markers limit above MARKERS_MAX_LIMIT', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    fetchMarkersAcrossInstancesMock.mockReset();
    fetchMarkersAcrossInstancesMock.mockResolvedValue(EMPTY_RESULT);
    fetchLocalMarkersMock.mockReset();
    fetchLocalMarkersMock.mockResolvedValue({ meta: { total: 0, limit: 25000, offset: 0 }, markers: [] });
    app = buildApp();
  });

  it('answers an unknown network (another exchange\'s id) as unserved, not a 500', async () => {
    vi.mocked(replyForUnservedDomain).mockImplementationOnce(async (reply) =>
      reply.code(403).send({ error: 'UNSERVED_DOMAIN_BINDING', message: 'unserved' })
    );
    const res = await app.inject({ method: 'GET', url: query({ item_network: 'exchange-b.local' }) });

    expect(res.statusCode).toBe(403);
    expect(fetchMarkersAcrossInstancesMock).not.toHaveBeenCalled();
  });

  it('caps a larger GET limit at MARKERS_MAX_LIMIT instead of rejecting the request', async () => {
    const res = await app.inject({ method: 'GET', url: query({ limit: '50000' }) });

    expect(res.statusCode).toBe(200);
    expect(fetchMarkersAcrossInstancesMock.mock.calls[0][0].filters.limit).toBe(25000);
  });

  it('passes a GET limit within MARKERS_MAX_LIMIT through unchanged', async () => {
    const res = await app.inject({ method: 'GET', url: query({ limit: '1000' }) });

    expect(res.statusCode).toBe(200);
    expect(fetchMarkersAcrossInstancesMock.mock.calls[0][0].filters.limit).toBe(1000);
  });

  it('caps a larger peer limit at MARKERS_MAX_LIMIT instead of rejecting the request', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/network/item/markers_local',
      payload: { item_network: NET, item_domain: DOMAIN, limit: 50000, offset: 0 },
    });

    expect(res.statusCode).toBe(200);
    expect(fetchLocalMarkersMock.mock.calls[0][0].limit).toBe(25000);
  });
});

describe('GET /api/v1/network/item/markers — other exchanges\' records', () => {
  let app: FastifyInstance;

  const OWN = {
    item_id: '11111111-1111-4111-8111-111111111111',
    item_domain: DOMAIN,
    item_instance_url: 'http://b.local',
    item_locations: [{ lat: 12.9, lng: 77.5 }],
  };
  const OWN_RESULT = {
    meta: { total: 1, limit: 200, offset: 0, partial: false, unavailable_instances: [] },
    markers: [OWN],
  };
  function searchItem(id: string, extra: Record<string, unknown> = {}) {
    // A copy as signals-search stores and returns it.
    return {
      item_network: 'exchange-a.local',
      item_domain: DOMAIN,
      item_type: ITEM_TYPE,
      item_id: id,
      item_state: { city: 'Pune' },
      item_locations: [{ lat: 18.5, lng: 73.8 }],
      item_instance_url: 'http://a.local',
      item_schema_url: null,
      created_at: '2026-12-08T00:00:00.000Z',
      updated_at: '2026-12-08T00:00:00.000Z',
      created_by: 'system',
      lifecycle_status: 'live',
      ...extra,
    };
  }
  const COPY_ID = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => {
    searchCfg.url = 'http://signals-search:3100';
    searchCfg.api_key = 'k';
    fetchMarkersAcrossInstancesMock.mockReset();
    fetchMarkersAcrossInstancesMock.mockResolvedValue(OWN_RESULT);
    searchSignalsMock.mockReset();
    searchSignalsMock.mockResolvedValue({ items: [searchItem(COPY_ID)], meta: { total: 1 } });
    fetchLocalItemsMock.mockReset();
    fetchLocalItemsMock.mockResolvedValue({ items: [], meta: { total: 0 } });
    isAdapterCallerMock.mockReset();
    isAdapterCallerMock.mockResolvedValue(false);
    // fastify-qs, as the real app, so `item_state[field]=...` reaches the route.
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.register(fastifyQs);
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.register(markers, { prefix: '/api/v1/network' });
    return () => {
      searchCfg.url = undefined;
      searchCfg.api_key = undefined;
      searchCfg.exchange_network_id = undefined;
    };
  });

  const BBOX = { min_lat: '10', min_lng: '70', max_lat: '20', max_lng: '80' };

  it('shows copies only for an exchange-only domain: no own markers, no fan-out', async () => {
    servedMock.mockReturnValue(false);
    searchCfg.exchange_network_id = NET;
    try {
      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }) });

      expect(res.statusCode).toBe(200);
      expect(fetchMarkersAcrossInstancesMock).not.toHaveBeenCalled();
      const body = JSON.parse(res.body);
      expect(body.markers.map((m: { item_id: string }) => m.item_id)).toEqual([COPY_ID]);
      expect(searchSignalsMock.mock.calls[0][0]).toMatchObject({ exchangeScope: 'other' });
    } finally {
      servedMock.mockReturnValue(true);
    }
  });

  it('adds copies after own markers, tagged and carrying their public fields', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }) });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.meta.total).toBe(2);
    expect(body.markers[0]).toEqual(OWN);
    expect(body.markers[1]).toEqual({
      item_id: COPY_ID,
      item_domain: DOMAIN,
      item_instance_url: 'http://a.local',
      item_locations: [{ lat: 18.5, lng: 73.8 }],
      item_type: ITEM_TYPE,
      item_state: { city: 'Pune' },
      item_network: 'exchange-a.local',
    });
  });

  it('exchange_scope local: own markers only, discover not asked for copies', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX, exchange_scope: 'local' }) });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).markers).toEqual([OWN]);
    expect(searchSignalsMock).not.toHaveBeenCalled();
  });

  it('exchange_scope other: copies only, own markers not read', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX, exchange_scope: 'other' }) });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.markers.map((m: { item_id: string }) => m.item_id)).toEqual([COPY_ID]);
    expect(body.meta.total).toBe(1);
    expect(fetchMarkersAcrossInstancesMock).not.toHaveBeenCalled();
    expect(searchSignalsMock.mock.calls[0][0]).toMatchObject({ exchangeScope: 'other' });
  });

  it('rejects an unknown exchange_scope', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, exchange_scope: 'mine' }) });
    expect(res.statusCode).toBe(400);
  });

  it('asks discover for the map area, q and allowed filters, one page of 100', async () => {
    await app.inject({
      method: 'GET',
      url: `${query({ item_type: ITEM_TYPE, q: 'pune', ...BBOX })}&item_state[city]=Pune&item_state[phone]=1`,
    });

    expect(searchSignalsMock).toHaveBeenCalledTimes(1);
    const [input, options] = searchSignalsMock.mock.calls[0];
    expect(options).toBeUndefined();
    expect(input).toMatchObject({
      network: NET,
      domain: DOMAIN,
      itemType: ITEM_TYPE,
      q: 'pune',
      minLat: 10,
      minLng: 70,
      maxLat: 20,
      maxLng: 80,
      limit: 100,
      offset: 0,
    });
    // The private field is dropped, as for discover.
    expect(input.filters).toEqual([{ field: 'city', values: ['Pune'], arrayValued: false }]);
  });

  it('sends a radius as a spatial filter and a bare centre as ordering only', async () => {
    await app.inject({
      method: 'GET',
      url: query({ item_type: ITEM_TYPE, item_latitude: '12', item_longitude: '77', radius_meters: '5000' }),
    });
    expect(searchSignalsMock.mock.calls[0][0]).toMatchObject({ lat: 12, lng: 77, distanceMeters: 5000 });

    await app.inject({
      method: 'GET',
      url: query({ item_type: ITEM_TYPE, item_latitude: '12', item_longitude: '77' }),
    });
    const second = searchSignalsMock.mock.calls[1][0];
    expect(second).toMatchObject({ orderingLat: 12, orderingLng: 77 });
    expect(second.lat).toBeUndefined();
  });

  it('leaves out own-exchange results, results without a location, and ids already shown', async () => {
    searchSignalsMock.mockResolvedValue({
      items: [
        searchItem('33333333-3333-4333-8333-333333333333', { item_network: NET, created_by: 'user-1' }),
        searchItem('44444444-4444-4444-8444-444444444444', { item_locations: [] }),
        searchItem(OWN.item_id),
      ],
      meta: { total: 3 },
    });

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    const body = JSON.parse(res.body);
    expect(body.markers).toEqual(OWN_RESULT.markers);
    // The total is the copies signals-search counted; only the page drops these.
    expect(body.meta.total).toBe(OWN_RESULT.meta.total + 3);
  });

  it('returns own markers only when discover fails', async () => {
    searchSignalsMock.mockRejectedValue(new Error('signals-search down'));

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(OWN_RESULT);
  });

  it('does not call discover without signals-search, without an item type, or for one record', async () => {
    await app.inject({ method: 'GET', url: query({}) });
    await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, item_id: OWN.item_id }) });
    searchCfg.url = undefined;
    await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(searchSignalsMock).not.toHaveBeenCalled();
    expect(fetchMarkersAcrossInstancesMock).toHaveBeenCalledTimes(3);
  });

  it('adds this instance\'s copies when discover fails and EXCHANGE_NETWORK_ID is the browsed network', async () => {
    searchCfg.exchange_network_id = NET;
    searchSignalsMock.mockRejectedValue(new Error('signals-search down'));
    fetchLocalItemsMock.mockResolvedValue({ items: [searchItem(COPY_ID)], meta: { total: 1 } });

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }) });

    expect(res.statusCode).toBe(200);
    const filters = fetchLocalItemsMock.mock.calls[0][0];
    expect(filters).toMatchObject({
      exchange_copies: { configured_networks: [NET], only: true },
      item_network: NET,
      item_type: ITEM_TYPE,
      lifecycle_filter: 'live_only',
      limit: 100,
      min_lat: 10,
    });
    const body = JSON.parse(res.body);
    expect(body.markers.at(-1)).toMatchObject({ item_id: COPY_ID, item_network: 'exchange-a.local' });
    expect(body.meta.total).toBe(OWN_RESULT.meta.total + 1);
  });

  it('reads this instance\'s copies when signals-search is not configured but EXCHANGE_NETWORK_ID is', async () => {
    searchCfg.url = undefined;
    searchCfg.exchange_network_id = NET;
    fetchLocalItemsMock.mockResolvedValue({ items: [searchItem(COPY_ID)], meta: { total: 1 } });

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(searchSignalsMock).not.toHaveBeenCalled();
    expect(JSON.parse(res.body).markers.at(-1)).toMatchObject({ item_id: COPY_ID });
  });

  it('gives the Exchange Adapter own markers only: no copies from discover or the local fallback', async () => {
    isAdapterCallerMock.mockResolvedValue(true);
    searchCfg.exchange_network_id = NET;
    fetchLocalItemsMock.mockResolvedValue({ items: [searchItem(COPY_ID)], meta: { total: 1 } });

    const res = await app.inject({
      method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }), headers: { 'x-api-key': 'sk_signals_adapter' },
    });

    expect(res.statusCode).toBe(200);
    expect(searchSignalsMock).not.toHaveBeenCalled();
    expect(fetchLocalItemsMock).not.toHaveBeenCalled();
    expect(JSON.parse(res.body)).toEqual(OWN_RESULT);
  });

  it('still gives another API-key caller the copies', async () => {
    const res = await app.inject({
      method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }), headers: { 'x-api-key': 'sk_signals_other_service' },
    });

    expect(JSON.parse(res.body).markers.at(-1)).toMatchObject({ item_id: COPY_ID, item_network: 'exchange-a.local' });
  });

  it('returns own markers when checking the API key fails', async () => {
    isAdapterCallerMock.mockRejectedValue(new Error('pool timeout'));

    const res = await app.inject({
      method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }), headers: { 'x-api-key': 'sk_signals_any' },
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(OWN_RESULT);
  });

  it('returns own markers when reading this instance\'s copies fails', async () => {
    searchCfg.url = undefined;
    searchCfg.exchange_network_id = NET;
    fetchLocalItemsMock.mockRejectedValue(new Error('pool timeout'));

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(OWN_RESULT);
  });

  it('never leaves a failed copies lookup unhandled while own markers load', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      isAdapterCallerMock.mockRejectedValue(new Error('pool timeout'));
      fetchMarkersAcrossInstancesMock.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(OWN_RESULT), 20))
      );

      const res = await app.inject({
        method: 'GET', url: query({ item_type: ITEM_TYPE }), headers: { 'x-api-key': 'sk_signals_any' },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(res.statusCode).toBe(200);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  describe('copies counted and paged like own markers', () => {
    const ownId = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
    const ownPage = (total: number, count: number, offset = 0) => ({
      meta: { total, limit: 20, offset, partial: false, unavailable_instances: [] },
      markers: Array.from({ length: count }, (_, i) => ({ ...OWN, item_id: ownId(offset + i) })),
    });

    it('counts every copy in total, not only the ones on this page', async () => {
      searchSignalsMock.mockResolvedValue({ items: [searchItem(COPY_ID)], meta: { total: 300 } });

      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }) });

      expect(JSON.parse(res.body).meta.total).toBe(OWN_RESULT.meta.total + 300);
    });

    it('fills the page up to limit: own markers first, then copies', async () => {
      fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(2, 2));
      searchSignalsMock.mockResolvedValue({
        items: [searchItem(COPY_ID), searchItem('33333333-3333-4333-8333-333333333333')],
        meta: { total: 7 },
      });

      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, limit: '3' }) });

      const body = JSON.parse(res.body);
      expect(body.markers.map((m: { item_id: string }) => m.item_id)).toEqual([ownId(0), ownId(1), COPY_ID]);
      expect(body.meta.total).toBe(9);
      expect(searchSignalsMock.mock.calls[0][0]).toMatchObject({ offset: 0, limit: 3 });
    });

    it('a page inside the own markers adds no copies, but still counts them', async () => {
      fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(50, 1));
      searchSignalsMock.mockResolvedValue({ items: [searchItem(COPY_ID)], meta: { total: 300 } });

      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, limit: '1' }) });

      const body = JSON.parse(res.body);
      expect(body.markers).toHaveLength(1);
      expect(body.markers[0].item_id).toBe(ownId(0));
      expect(body.meta.total).toBe(350);
    });

    it('a page past the own markers continues the copies where the earlier pages stopped', async () => {
      fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(50, 0, 60));

      await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, limit: '20', offset: '60' }) });

      expect(searchSignalsMock.mock.calls[0][0]).toMatchObject({ offset: 10, limit: 20 });
    });

    it('takes the copies\' total from this instance when signals-search is not used', async () => {
      searchCfg.url = undefined;
      searchCfg.exchange_network_id = NET;
      fetchLocalItemsMock.mockResolvedValue({ items: [searchItem(COPY_ID)], meta: { total: 120 } });

      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

      expect(JSON.parse(res.body).meta.total).toBe(OWN_RESULT.meta.total + 120);
    });
  });

  it('adds no local copies when EXCHANGE_NETWORK_ID is unset', async () => {
    searchSignalsMock.mockRejectedValue(new Error('signals-search down'));

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(fetchLocalItemsMock).not.toHaveBeenCalled();
    expect(JSON.parse(res.body)).toEqual(OWN_RESULT);
  });
});

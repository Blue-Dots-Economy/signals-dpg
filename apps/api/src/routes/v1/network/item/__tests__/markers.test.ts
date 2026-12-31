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
import { Writable } from 'node:stream';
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

function buildApp(stream?: Writable): FastifyInstance {
  const app = Fastify({ logger: stream ? { stream } : false }).withTypeProvider<ZodTypeProvider>();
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

describe('a failed markers read', () => {
  it.each([
    ['GET /item/markers', { method: 'GET', url: query({ q: 'hidden-value' }) }],
    [
      'POST /item/markers_local',
      {
        method: 'POST',
        url: '/api/v1/network/item/markers_local',
        payload: { item_network: NET, item_domain: DOMAIN, limit: 20, offset: 0, q: 'hidden-value' },
      },
    ],
  ] as const)('%s logs which list failed, never the search text or filters', async (_name, call) => {
    fetchMarkersAcrossInstancesMock.mockReset().mockRejectedValue(new Error('db unreachable'));
    fetchLocalMarkersMock.mockReset().mockRejectedValue(new Error('db unreachable'));
    const written: string[] = [];
    const app = buildApp(new Writable({ write: (chunk, _encoding, done) => (written.push(String(chunk)), done()) }));

    const res = await app.inject(call);

    expect(res.statusCode).toBe(500);
    const failure = written.map((line): Record<string, unknown> => JSON.parse(line)).find((line) => line.level === 50);
    expect(failure).toMatchObject({ err: { message: 'db unreachable' }, item_network: NET, item_domain: DOMAIN });
    expect(JSON.stringify(failure)).not.toContain('hidden-value');
    await app.close();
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
    verification_status: 'pending',
  };
  const OWN_RESULT = {
    meta: { total: 1, limit: 200, offset: 0, partial: false, unavailable_instances: [] },
    markers: [OWN],
  };
  function copyRow(id: string, extra: Record<string, unknown> = {}) {
    // A copy as stored: under the id of the exchange it came from.
    return {
      item_network: 'exchange-a.local',
      item_domain: DOMAIN,
      item_type: ITEM_TYPE,
      item_id: id,
      item_state: { city: 'Pune' },
      item_locations: [{ lat: 18.5, lng: 73.8 }],
      item_instance_url: 'http://a.local',
      item_schema_url: null,
      created_by: 'system',
      lifecycle_status: 'live',
      verification_status: 'pending',
      ...extra,
    };
  }
  const COPY_ID = '22222222-2222-4222-8222-222222222222';
  const copies = (rows: unknown[], total = rows.length) => ({ items: rows, meta: { total } });

  beforeEach(() => {
    searchCfg.url = 'http://signals-search:3100';
    searchCfg.api_key = 'k';
    searchCfg.exchange_network_id = NET;
    fetchMarkersAcrossInstancesMock.mockReset();
    fetchMarkersAcrossInstancesMock.mockResolvedValue(OWN_RESULT);
    searchSignalsMock.mockReset();
    fetchLocalItemsMock.mockReset();
    fetchLocalItemsMock.mockResolvedValue(copies([copyRow(COPY_ID)]));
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
    try {
      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }) });

      expect(res.statusCode).toBe(200);
      expect(fetchMarkersAcrossInstancesMock).not.toHaveBeenCalled();
      const body = JSON.parse(res.body);
      expect(body.markers.map((m: { item_id: string }) => m.item_id)).toEqual([COPY_ID]);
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
      verification_status: 'pending',
    });
    expect(searchSignalsMock).not.toHaveBeenCalled();
  });

  it('exchange_scope local: own markers only, copies not read', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX, exchange_scope: 'local' }) });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).markers).toEqual([OWN]);
    expect(fetchLocalItemsMock).not.toHaveBeenCalled();
  });

  it('exchange_scope other: copies only, own markers not read', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX, exchange_scope: 'other' }) });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.markers.map((m: { item_id: string }) => m.item_id)).toEqual([COPY_ID]);
    expect(body.meta.total).toBe(1);
    expect(fetchMarkersAcrossInstancesMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown exchange_scope', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, exchange_scope: 'mine' }) });
    expect(res.statusCode).toBe(400);
  });

  it('reads copies with the map area, q and filters of own markers', async () => {
    await app.inject({
      method: 'GET',
      url: `${query({ item_type: ITEM_TYPE, q: 'pune', ...BBOX })}&item_state[city]=Pune`,
    });

    expect(fetchLocalItemsMock).toHaveBeenCalledTimes(1);
    expect(fetchLocalItemsMock.mock.calls[0][0]).toMatchObject({
      exchange_copies: { configured_networks: [NET], only: true },
      item_network: NET,
      item_domain: DOMAIN,
      item_type: ITEM_TYPE,
      item_state: { city: 'Pune' },
      text_search: { q: 'pune', fields: ['city', 'skills'] },
      min_lat: 10,
      min_lng: 70,
      max_lat: 20,
      max_lng: 80,
      lifecycle_filter: 'live_only',
      offset: 0,
    });
  });

  it('passes a radius and a bare centre as own markers get them', async () => {
    await app.inject({
      method: 'GET',
      url: query({ item_type: ITEM_TYPE, item_latitude: '12', item_longitude: '77', radius_meters: '5000' }),
    });
    expect(fetchLocalItemsMock.mock.calls[0][0]).toMatchObject({ item_latitude: 12, item_longitude: 77, radius_meters: 5000 });
  });

  it('leaves out own-exchange rows, rows without a location, and ids already shown', async () => {
    fetchLocalItemsMock.mockResolvedValue(copies([
      copyRow('33333333-3333-4333-8333-333333333333', { item_network: NET, created_by: 'user-1' }),
      copyRow('44444444-4444-4444-8444-444444444444', { item_locations: [] }),
      copyRow(OWN.item_id),
    ]));

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    const body = JSON.parse(res.body);
    expect(body.markers).toEqual(OWN_RESULT.markers);
    expect(body.meta.total).toBe(OWN_RESULT.meta.total + 3);
  });

  it('reads no copies without EXCHANGE_NETWORK_ID, without an item type, or for one record', async () => {
    await app.inject({ method: 'GET', url: query({}) });
    await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, item_id: OWN.item_id }) });
    searchCfg.exchange_network_id = undefined;
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(fetchLocalItemsMock).not.toHaveBeenCalled();
    expect(fetchMarkersAcrossInstancesMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(res.body)).toEqual(OWN_RESULT);
  });

  it('reads no copies for a network other than the exchange network', async () => {
    searchCfg.exchange_network_id = 'another_network';

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(fetchLocalItemsMock).not.toHaveBeenCalled();
    expect(JSON.parse(res.body)).toEqual(OWN_RESULT);
  });

  it('gives the Exchange Adapter own markers only', async () => {
    isAdapterCallerMock.mockResolvedValue(true);

    const res = await app.inject({
      method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }), headers: { 'x-api-key': 'sk_signals_adapter' },
    });

    expect(res.statusCode).toBe(200);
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
      fetchLocalItemsMock.mockResolvedValue(copies([copyRow(COPY_ID)], 300));

      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, ...BBOX }) });

      expect(JSON.parse(res.body).meta.total).toBe(OWN_RESULT.meta.total + 300);
    });

    it('fills the page up to limit: own markers first, then copies', async () => {
      fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(2, 2));
      fetchLocalItemsMock.mockResolvedValue(
        copies([copyRow(COPY_ID), copyRow('33333333-3333-4333-8333-333333333333')], 7)
      );

      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, limit: '3' }) });

      const body = JSON.parse(res.body);
      expect(body.markers.map((m: { item_id: string }) => m.item_id)).toEqual([ownId(0), ownId(1), COPY_ID]);
      expect(body.meta.total).toBe(9);
      expect(fetchLocalItemsMock.mock.calls[0][0]).toMatchObject({ offset: 0, limit: 3 });
    });

    it('a page inside the own markers adds no copies, but still counts them', async () => {
      fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(50, 1));
      fetchLocalItemsMock.mockResolvedValue(copies([copyRow(COPY_ID)], 300));

      const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, limit: '1' }) });

      const body = JSON.parse(res.body);
      expect(body.markers).toHaveLength(1);
      expect(body.markers[0].item_id).toBe(ownId(0));
      expect(body.meta.total).toBe(350);
    });

    it('a page past the own markers continues the copies where the earlier pages stopped', async () => {
      fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(50, 0, 60));

      await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, limit: '20', offset: '60' }) });

      expect(fetchLocalItemsMock.mock.calls[0][0]).toMatchObject({ offset: 10, limit: 20 });
    });
  });
});

describe('GET /api/v1/network/item/markers — review fixes', () => {
  let app: FastifyInstance;
  const OWN_ID = '11111111-1111-4111-8111-111111111111';
  const ownPage = (total: number) => ({
    meta: { total, limit: 1000, offset: 0, partial: false, unavailable_instances: [] },
    markers: [{ item_id: OWN_ID, item_domain: DOMAIN, item_instance_url: 'http://b.local', item_locations: [{ lat: 12.9, lng: 77.5 }], verification_status: 'pending' }],
  });
  const copy = (id: string, extra: Record<string, unknown> = {}) => ({
    item_network: 'exchange-a.local', item_domain: DOMAIN, item_type: ITEM_TYPE, item_id: id,
    item_state: { city: 'Pune' }, item_locations: [{ lat: 18.5, lng: 73.8 }],
    item_instance_url: 'http://a.local', item_schema_url: null, created_by: 'system', lifecycle_status: 'live', verification_status: 'pending',
    ...extra,
  });
  const GOOD = '22222222-2222-4222-8222-222222222222';

  beforeEach(() => {
    searchCfg.url = 'http://signals-search:3100';
    searchCfg.api_key = 'k';
    searchCfg.exchange_network_id = undefined;
    fetchMarkersAcrossInstancesMock.mockReset();
    fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(500));
    searchSignalsMock.mockReset();
    // With the exchange off, signals-search ignores exchangeScope and answers
    // with the network's own records.
    searchSignalsMock.mockResolvedValue({ items: [copy(OWN_ID, { item_network: NET })], meta: { total: 500 } });
    fetchLocalItemsMock.mockReset();
    fetchLocalItemsMock.mockResolvedValue({ items: [], meta: { total: 0 } });
    isAdapterCallerMock.mockReset();
    isAdapterCallerMock.mockResolvedValue(false);
    app = buildApp();
    return () => {
      searchCfg.url = undefined;
      searchCfg.api_key = undefined;
      searchCfg.exchange_network_id = undefined;
    };
  });

  it('counts own markers only when the browsed network is not the exchange network', async () => {
    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).meta.total).toBe(500);
    expect(searchSignalsMock).not.toHaveBeenCalled();
  });

  it('narrows copies by q, as own markers are', async () => {
    searchCfg.exchange_network_id = NET;

    await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, q: 'plumber' }) });

    expect(searchSignalsMock).not.toHaveBeenCalled();
    expect(fetchLocalItemsMock.mock.calls[0][0].text_search).toEqual({ q: 'plumber', fields: ['city', 'skills'] });
  });

  it('fills the page with copies beyond 100', async () => {
    searchCfg.exchange_network_id = NET;
    fetchMarkersAcrossInstancesMock.mockResolvedValue({ ...ownPage(0), markers: [] });

    await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE, limit: '1000' }) });

    expect(fetchLocalItemsMock.mock.calls[0][0]).toMatchObject({ limit: 1000, offset: 0 });
  });

  it('drops a copy the marker response cannot carry instead of failing the map', async () => {
    searchCfg.exchange_network_id = NET;
    fetchMarkersAcrossInstancesMock.mockResolvedValue(ownPage(1));
    fetchLocalItemsMock.mockResolvedValue({
      items: [
        copy(GOOD),
        copy('33333333-3333-3333-3333-333333333333'),
        copy('44444444-4444-4444-8444-444444444444', { item_locations: [{ lat: 200, lng: 73.8 }] }),
        copy('55555555-5555-4555-8555-555555555555', { item_instance_url: 'not a url' }),
      ],
      meta: { total: 4 },
    });

    const res = await app.inject({ method: 'GET', url: query({ item_type: ITEM_TYPE }) });

    expect(res.statusCode).toBe(200);
    const ids = JSON.parse(res.body).markers.map((m: { item_id: string }) => m.item_id);
    expect(ids).toEqual([OWN_ID, GOOD]);
  });
});

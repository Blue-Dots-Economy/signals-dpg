import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

/** GET /api/v1/geo/place: the point of a place picked in the browser (Mappls). */

let signedIn = true;
let serviceClient: string | undefined;

vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!signedIn) {
      return reply.status(401).send({ code: 'UNAUTHORIZED', error: 'Unauthorized', message: 'no' });
    }
    request.user = { id: 'u1', email: 'a@b.c', name: 'A', role: 'user' };
    if (serviceClient) request.service_client_id = serviceClient;
  },
  auth_middleware_if_enabled: vi.fn(),
}));

const cfg = vi.hoisted(() => ({
  provider: 'mappls',
  api_key: 'cloud-key',
  resolve_timeout_ms: 1500,
  place_timeout_ms: 4000,
  place_daily_cap: 100,
  place_user_per_minute: 2,
  cache_ttl_seconds: 2592000,
  cache_negative_ttl_seconds: 3600,
}));
vi.mock('@/config', () => ({ geocodingConfig: cfg }));

const { store, redisGet, redisSet } = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    redisGet: vi.fn(async (k: string) => store.get(k) ?? null),
    redisSet: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return 'OK';
    }),
  };
});
vi.mock('@api/db/secondary/redis', () => ({ redis: { get: redisGet, set: redisSet } }));

const counts = new Map<string, number>();
vi.mock('@/utils/rate_window', () => ({
  incrWithinWindow: async (key: string) => {
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return n;
  },
}));

const { SpendCapError, assertWithinDailyCap } = vi.hoisted(() => {
  class SpendCapError extends Error {}
  return { SpendCapError, assertWithinDailyCap: vi.fn() };
});
vi.mock('@/services/geocoding/geo_resolver', () => ({
  SpendCapError,
  assertWithinDailyCap: (...args: unknown[]) => assertWithinDailyCap(...args),
  resolvePlace: vi.fn(),
}));

const placeWithMappls = vi.fn();
vi.mock('@/services/geocoding/geocoders/mappls', () => ({
  placeWithMappls: (...args: unknown[]) => placeWithMappls(...args),
}));

import { GeoConfigError, GeoQuotaError } from '@/services/geocoding/geo_errors';

const logs: Record<string, unknown>[] = [];
const logStream = { write: (line: string) => logs.push(JSON.parse(line) as Record<string, unknown>) };

async function get(url: string, headers: Record<string, string> = {}) {
  const { default: geo_routes } = await import('../geo_routes');
  const app = Fastify({ logger: { level: 'info', stream: logStream } });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(geo_routes, { prefix: '/api/v1/geo' });
  await app.ready();
  const res = await app.inject({ method: 'GET', url, headers });
  await app.close();
  return res;
}

beforeEach(() => {
  signedIn = true;
  serviceClient = undefined;
  logs.length = 0;
  cfg.provider = 'mappls';
  counts.clear();
  store.clear();
  redisGet.mockClear();
  redisSet.mockClear();
  cfg.cache_ttl_seconds = 2592000;
  cfg.cache_negative_ttl_seconds = 3600;
  assertWithinDailyCap.mockReset();
  placeWithMappls.mockReset();
});

describe('GET /api/v1/geo/place', () => {
  it('returns the point of a picked suggestion', async () => {
    placeWithMappls.mockResolvedValue({ lat: 12.93, lng: 77.62 });
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lat: 12.93, lng: 77.62 });
    expect(placeWithMappls).toHaveBeenCalledWith('OFMHEY', 'cloud-key', 4000);
  });

  it('404s an unknown place', async () => {
    placeWithMappls.mockResolvedValue(null);
    const res = await get('/api/v1/geo/place?ref=ZZZZZ9');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('LOCATION_NOT_RESOLVED');
  });

  it('503s GEO_CONFIG_ERROR when Mappls returns no coordinates', async () => {
    placeWithMappls.mockRejectedValue(new GeoConfigError('no coordinates'));
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('GEO_CONFIG_ERROR');
  });

  it('503s GEOCODER_UNAVAILABLE, not GEO_CONFIG_ERROR, when the Mappls quota is spent', async () => {
    placeWithMappls.mockRejectedValue(new GeoQuotaError('limit reached'));
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('GEOCODER_UNAVAILABLE');
  });

  it('503s GEOCODER_UNAVAILABLE on a provider failure', async () => {
    placeWithMappls.mockRejectedValue(new Error('mappls place details http 500'));
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('GEOCODER_UNAVAILABLE');
  });

  it('401s a caller who is not signed in', async () => {
    signedIn = false;
    expect((await get('/api/v1/geo/place?ref=OFMHEY')).statusCode).toBe(401);
    expect(placeWithMappls).not.toHaveBeenCalled();
  });

  it('403s an x-api-key caller', async () => {
    const res = await get('/api/v1/geo/place?ref=OFMHEY', { 'x-api-key': 'k' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('GEO_PLACE_NOT_ALLOWED');
    expect(placeWithMappls).not.toHaveBeenCalled();
  });

  it('403s a client-credentials caller', async () => {
    serviceClient = 'aggregator-dpg';
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('GEO_PLACE_NOT_ALLOWED');
    expect(placeWithMappls).not.toHaveBeenCalled();
  });

  it('upper-cases the ref for the cache key and the Mappls call', async () => {
    placeWithMappls.mockResolvedValue({ lat: 1, lng: 2 });
    expect((await get('/api/v1/geo/place?ref=ofmhey')).statusCode).toBe(200);
    expect(placeWithMappls).toHaveBeenCalledWith('OFMHEY', 'cloud-key', 4000);
    expect(redisSet.mock.calls[0][0]).toBe('geo:place-ref:v1:mappls:OFMHEY');
  });

  it('logs the provider error behind a 503', async () => {
    placeWithMappls.mockRejectedValue(new Error('mappls place details http 500'));
    await get('/api/v1/geo/place?ref=OFMHEY');
    expect(logs).toContainEqual(
      expect.objectContaining({
        operation: 'geo.place',
        status: 'failure',
        reason: 'provider_error',
        error: 'mappls place details http 500',
        error_type: 'Error',
      }),
    );
  });

  it('404s when the deployment does not use Mappls', async () => {
    cfg.provider = 'google-maps';
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('GEO_PLACE_NOT_AVAILABLE');
  });

  it('counts against the place budget and 429s past the per-user minute limit', async () => {
    placeWithMappls.mockResolvedValue({ lat: 1, lng: 2 });
    await get('/api/v1/geo/place?ref=OFMHEY');
    await get('/api/v1/geo/place?ref=OFMHEZ');
    const res = await get('/api/v1/geo/place?ref=OFMHEW');
    expect(res.statusCode).toBe(429);
    expect(placeWithMappls).toHaveBeenCalledTimes(2);
    expect(assertWithinDailyCap).toHaveBeenCalledWith(100, 'place');
  });

  it('counts every live lookup against the daily cap', async () => {
    placeWithMappls.mockResolvedValue({ lat: 1, lng: 2 });
    expect((await get('/api/v1/geo/place?ref=OFMHEY')).statusCode).toBe(200);
    expect(assertWithinDailyCap).toHaveBeenCalledWith(100, 'place');
  });

  it('503s when the daily budget is spent', async () => {
    assertWithinDailyCap.mockRejectedValue(new SpendCapError('cap'));
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('GEOCODER_UNAVAILABLE');
    expect(placeWithMappls).not.toHaveBeenCalled();
  });

  it('serves a cached point without calling Mappls or counting against the limits', async () => {
    store.set('geo:place-ref:v1:mappls:OFMHEY', JSON.stringify({ lat: 12.93, lng: 77.62 }));
    for (let i = 0; i < 3; i++) {
      const res = await get('/api/v1/geo/place?ref=OFMHEY');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ lat: 12.93, lng: 77.62 });
    }
    expect(placeWithMappls).not.toHaveBeenCalled();
    expect(counts.size).toBe(0);
    expect(assertWithinDailyCap).not.toHaveBeenCalled();
  });

  it('stores a found point with the cache TTL', async () => {
    placeWithMappls.mockResolvedValue({ lat: 12.93, lng: 77.62 });
    await get('/api/v1/geo/place?ref=OFMHEY');
    expect(redisSet).toHaveBeenCalledWith(
      'geo:place-ref:v1:mappls:OFMHEY',
      JSON.stringify({ lat: 12.93, lng: 77.62 }),
      'EX',
      2592000,
    );
  });

  it('caches a not-found with the negative TTL and answers it from cache', async () => {
    placeWithMappls.mockResolvedValue(null);
    await get('/api/v1/geo/place?ref=ZZZZZ9');
    expect(redisSet).toHaveBeenCalledWith('geo:place-ref:v1:mappls:ZZZZZ9', '__no_result__', 'EX', 3600);
    const res = await get('/api/v1/geo/place?ref=ZZZZZ9');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('LOCATION_NOT_RESOLVED');
    expect(placeWithMappls).toHaveBeenCalledTimes(1);
  });

  it('does not cache a provider error or a config error', async () => {
    placeWithMappls.mockRejectedValueOnce(new Error('mappls place details http 500'));
    placeWithMappls.mockRejectedValueOnce(new GeoConfigError('no coordinates'));
    await get('/api/v1/geo/place?ref=OFMHEY');
    await get('/api/v1/geo/place?ref=OFMHEY');
    expect(redisSet).not.toHaveBeenCalled();
  });

  it('stores nothing when the TTL is 0', async () => {
    cfg.cache_ttl_seconds = 0;
    cfg.cache_negative_ttl_seconds = 0;
    placeWithMappls.mockResolvedValue({ lat: 1, lng: 2 });
    await get('/api/v1/geo/place?ref=OFMHEY');
    expect(redisGet).not.toHaveBeenCalled();
    expect(redisSet).not.toHaveBeenCalled();
  });

  it('looks up live when Redis fails on read and write', async () => {
    redisGet.mockRejectedValueOnce(new Error('redis down'));
    redisSet.mockRejectedValueOnce(new Error('redis down'));
    placeWithMappls.mockResolvedValue({ lat: 1, lng: 2 });
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lat: 1, lng: 2 });
    expect(placeWithMappls).toHaveBeenCalledTimes(1);
  });

  it('400s a ref that is not a place id', async () => {
    const res = await get('/api/v1/geo/place?ref=../etc');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ statusCode: 400, code: 'FST_ERR_VALIDATION', error: 'Bad Request' });
  });
});

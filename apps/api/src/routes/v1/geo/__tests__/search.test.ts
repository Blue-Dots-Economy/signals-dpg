import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

/** GET /api/v1/geo/suggest and /place: browser place search through the API (Mappls). */

let signedIn = true;

vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!signedIn) {
      return reply.status(401).send({ code: 'UNAUTHORIZED', error: 'Unauthorized', message: 'no' });
    }
    request.user = { id: 'u1', email: 'a@b.c', name: 'A', role: 'user' };
  },
  auth_middleware_if_enabled: vi.fn(),
}));

const cfg = vi.hoisted(() => ({
  provider: 'mappls',
  api_key: 'cloud-key',
  resolve_timeout_ms: 1500,
  suggest_daily_cap: 100,
  suggest_user_per_minute: 2,
}));
vi.mock('@/config', () => ({ geocodingConfig: cfg }));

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

const suggestWithMappls = vi.fn();
const placeWithMappls = vi.fn();
vi.mock('@/services/geocoding/mappls', () => ({
  suggestWithMappls: (...args: unknown[]) => suggestWithMappls(...args),
  placeWithMappls: (...args: unknown[]) => placeWithMappls(...args),
}));

import { GeoConfigError } from '@/services/geocoding/geo_errors';

async function get(url: string) {
  const { default: geo_routes } = await import('../geo_routes');
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(geo_routes, { prefix: '/api/v1/geo' });
  await app.ready();
  const res = await app.inject({ method: 'GET', url });
  await app.close();
  return res;
}

beforeEach(() => {
  signedIn = true;
  cfg.provider = 'mappls';
  counts.clear();
  assertWithinDailyCap.mockReset();
  suggestWithMappls.mockReset();
  placeWithMappls.mockReset();
});

describe('GET /api/v1/geo/suggest', () => {
  it('returns suggestions from Mappls with the cloud key', async () => {
    suggestWithMappls.mockResolvedValue([{ label: 'Koramangala, Bengaluru', ref: 'OFMHEY' }]);
    const res = await get('/api/v1/geo/suggest?q=koramangala');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ suggestions: [{ label: 'Koramangala, Bengaluru', ref: 'OFMHEY' }] });
    expect(suggestWithMappls).toHaveBeenCalledWith('koramangala', 'cloud-key', 1500);
    expect(assertWithinDailyCap).toHaveBeenCalledWith(100, 'suggest');
  });

  it('401s a caller who is not signed in', async () => {
    signedIn = false;
    expect((await get('/api/v1/geo/suggest?q=koramangala')).statusCode).toBe(401);
    expect(suggestWithMappls).not.toHaveBeenCalled();
  });

  it('404s when the deployment does not use Mappls', async () => {
    cfg.provider = 'google-maps';
    const res = await get('/api/v1/geo/suggest?q=koramangala');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('GEO_SEARCH_NOT_AVAILABLE');
  });

  it('returns [] for masked PII without calling Mappls or counting', async () => {
    const res = await get(`/api/v1/geo/suggest?q=${encodeURIComponent('+91-XX-XXXX-X123')}`);
    expect(res.json()).toEqual({ suggestions: [] });
    expect(suggestWithMappls).not.toHaveBeenCalled();
    expect(counts.size).toBe(0);
  });

  it('429s past the per-user minute limit', async () => {
    suggestWithMappls.mockResolvedValue([]);
    await get('/api/v1/geo/suggest?q=abc');
    await get('/api/v1/geo/suggest?q=abd');
    const res = await get('/api/v1/geo/suggest?q=abe');
    expect(res.statusCode).toBe(429);
    expect(suggestWithMappls).toHaveBeenCalledTimes(2);
  });

  it('503s when the daily budget is spent', async () => {
    assertWithinDailyCap.mockRejectedValue(new SpendCapError('cap'));
    const res = await get('/api/v1/geo/suggest?q=abc');
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('GEOCODER_UNAVAILABLE');
    expect(suggestWithMappls).not.toHaveBeenCalled();
  });

  it('503s GEO_CONFIG_ERROR when the key is refused', async () => {
    suggestWithMappls.mockRejectedValue(new GeoConfigError('refused'));
    const res = await get('/api/v1/geo/suggest?q=abc');
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('GEO_CONFIG_ERROR');
  });

  it('400s an empty query', async () => {
    expect((await get('/api/v1/geo/suggest?q=%20')).statusCode).toBe(400);
  });
});

describe('GET /api/v1/geo/place', () => {
  it('returns the point of a picked suggestion', async () => {
    placeWithMappls.mockResolvedValue({ lat: 12.93, lng: 77.62 });
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lat: 12.93, lng: 77.62 });
    expect(placeWithMappls).toHaveBeenCalledWith('OFMHEY', 'cloud-key', 1500);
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

  it('503s GEOCODER_UNAVAILABLE on a provider failure', async () => {
    placeWithMappls.mockRejectedValue(new Error('mappls place details http 500'));
    const res = await get('/api/v1/geo/place?ref=OFMHEY');
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('GEOCODER_UNAVAILABLE');
  });

  it('400s a ref that is not a place id', async () => {
    expect((await get('/api/v1/geo/place?ref=../etc')).statusCode).toBe(400);
  });
});

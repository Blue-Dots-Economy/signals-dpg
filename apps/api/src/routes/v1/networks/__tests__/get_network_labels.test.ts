import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';

vi.mock('@/network_labels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/network_labels')>();
  return { ...actual, getNetworkLabels: vi.fn() };
});

const { getNetworkLabels } = await import('@/network_labels');
const { get_network_labels } = await import('../get_network_labels.js');

const en = { labels: { schemas: { 'seeker/profile_1.0': { title: 'Seeker profile' } } }, etag: '"en-etag"' };
const hi = { labels: { schemas: { 'seeker/profile_1.0': { title: 'प्रोफ़ाइल' } } }, etag: '"hi-etag"' };

async function buildApp() {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(get_network_labels, { prefix: '/networks' });
  return app;
}

beforeEach(() => {
  vi.mocked(getNetworkLabels).mockResolvedValue(new Map([['blue_dot', new Map([['en', en], ['hi', hi]])]]));
});

describe('GET /networks/{network_id}/labels', () => {
  it('answers in the language Accept-Language asks for, with caching headers', async () => {
    const res = await (await buildApp()).inject({ url: '/networks/blue_dot/labels', headers: { 'accept-language': 'hi-IN,hi;q=0.9,en;q=0.8' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ network_id: 'blue_dot', locale: 'hi', labels: hi.labels });
    expect(res.headers).toMatchObject({
      'content-language': 'hi',
      vary: 'Accept-Language',
      etag: '"hi-etag"',
      'cache-control': 'public, max-age=300',
    });
  });

  it('keeps a Vary value set before it, such as CORS Origin', async () => {
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.addHook('onRequest', async (_req, reply) => {
      reply.header('vary', 'Origin');
    });
    await app.register(get_network_labels, { prefix: '/networks' });
    const res = await app.inject({ url: '/networks/blue_dot/labels', headers: { 'accept-language': 'hi' } });
    expect(res.headers.vary).toBe('Origin, Accept-Language');
  });

  it('falls back to English for a language the network has no labels in', async () => {
    const res = await (await buildApp()).inject({ url: '/networks/blue_dot/labels', headers: { 'accept-language': 'fr-FR,fr' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().locale).toBe('en');
    expect(res.headers['content-language']).toBe('en');
  });

  it('answers English with no Accept-Language at all', async () => {
    const res = await (await buildApp()).inject({ url: '/networks/blue_dot/labels' });
    expect(res.json().locale).toBe('en');
  });

  it('answers 304 when If-None-Match carries the current ETag', async () => {
    const res = await (await buildApp()).inject({
      url: '/networks/blue_dot/labels',
      headers: { 'accept-language': 'hi', 'if-none-match': 'W/"hi-etag"' },
    });
    expect(res.statusCode).toBe(304);
    expect(res.body).toBe('');
    expect(res.headers.etag).toBe('"hi-etag"');
  });

  it('answers 200 when the ETag is for another language', async () => {
    const res = await (await buildApp()).inject({
      url: '/networks/blue_dot/labels',
      headers: { 'accept-language': 'hi', 'if-none-match': '"en-etag"' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('answers 404 problem details for a network this instance does not serve', async () => {
    const res = await (await buildApp()).inject({ url: '/networks/purple_dot/labels' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toMatchObject({ status: 404, code: 'network_not_found', error: 'NETWORK_NOT_FOUND' });
  });

  it('rejects a malformed network id', async () => {
    const res = await (await buildApp()).inject({ url: '/networks/Blue-Dot/labels' });
    expect(res.statusCode).toBe(400);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { apiCorsOptions } from '@/plugins/cors';
import { EXPORT_EXPOSED_HEADERS } from '@/services/action_export/headers';

const ORIGIN = 'https://ui.example.org';

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

// The app's CORS options, in front of a stand-in for GET /items/{id} that
// answers with an ETag as the real route does.
async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(cors, apiCorsOptions([ORIGIN]));
  instance.get('/api/v1/items/:item_id', async (_request, reply) => reply.header('etag', '"3-0a1b2c3d"').send({}));
  return instance;
}

describe('apiCorsOptions', () => {
  it('lets the cross-origin UI read the ETag of an item read, for its If-Match', async () => {
    app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/items/i-1', headers: { origin: ORIGIN } });

    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
    const exposed = String(res.headers['access-control-expose-headers'])
      .split(',')
      .map((h) => h.trim());
    expect(exposed).toContain('ETag');
    // The export headers stay readable too.
    for (const h of EXPORT_EXPOSED_HEADERS) expect(exposed).toContain(h);
  });

  it('refuses an origin that is not allowed', async () => {
    app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/items/i-1',
      headers: { origin: 'https://elsewhere.example.org' },
    });

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

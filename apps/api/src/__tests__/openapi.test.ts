import { describe, it, expect, vi } from 'vitest';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';

// Load the committed dump env BEFORE the config module is imported. `override`
// is required: dotenv leaves an already-set process.env var untouched, so a
// value leaked by an earlier-running test file (e.g. a bare `localhost`
// API_DOMAIN) would otherwise survive and make getCurrentApiBaseUrl throw
// `Invalid URL` when the config module is re-imported under the full suite.
loadEnv({
  path: fileURLToPath(new URL('../../scripts/dump_openapi.env', import.meta.url)),
  override: true,
});

describe('buildApp wiring', () => {
  // The raw-body parser is what peer_instance_guard hashes. Every other test of
  // it registers the plugin on its own Fastify instance, so nothing caught a
  // deletion of the single `registerRawBodyCapture(app)` line in app.ts — and
  // the guard silently falls back to re-serializing `request.body`, which is
  // the bug this whole mechanism exists to avoid.
  // 15s, not the default 5s: this is the one test that builds the WHOLE app
  // (~2.4s on its own), and under the full 162-file parallel run it tips past
  // 5s on contention alone. The assertion itself is unaffected — raising the
  // budget beats making the suite's result depend on machine load.
  it('registers the raw-body capture, so peer requests hash the bytes as sent', { timeout: 15_000 }, async () => {
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    // A body with whitespace JSON.stringify would never emit: if `rawBody` is
    // the wire string this survives verbatim; if it were re-serialized it would
    // come back normalised.
    const payload = '{"a":1,   "b":2}';
    app.post('/__rawbody_probe', { config: { rbac: { access: 'public' } } }, async (request) => ({
      raw: (request as { rawBody?: string }).rawBody ?? null,
    }));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/__rawbody_probe',
      headers: { 'content-type': 'application/json' },
      payload,
    });

    expect(res.json().raw).toBe(payload);
    await app.close();
  });
});

describe('OpenAPI spec generation', () => {
  it('builds a spec with real metadata and a non-empty path surface', async () => {
    // Explicit + resetModules so this test's outcome doesn't depend on
    // whichever env value a previous test (or test file) left behind — it
    // always gets a fresh module graph built with API_REFERENCE_ENABLED=true.
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
    const { buildApp } = await import('@/app');
    const app = await buildApp();
    await app.ready();
    const spec = app.swagger() as {
      info: { title: string; version: string };
      servers?: Array<{ url: string }>;
      paths: Record<string, unknown>;
    };
    expect(spec.info.title).toBe('Signals DPG API');
    expect(spec.info.version).not.toBe(''); // sourced from package.json
    expect(spec.servers?.[0]?.url).toBeTruthy();
    expect(Object.keys(spec.paths).length).toBeGreaterThan(40);
    await app.close();
  }, 30_000);

  // signals-dpg#1105, #1177: the old item and action routes are gone;
  // `/action/perform` stays as a deprecated alias for the voice bot, and export
  // is not part of #1060.
  it('serves the new item and action routes, not the old ones', async () => {
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
    const { buildApp } = await import('@/app');
    const app = await buildApp();
    await app.ready();
    const paths = Object.keys((app.swagger() as { paths: Record<string, unknown> }).paths);
    const legacy = paths.filter((p) => p.startsWith('/api/v1/item/') || p.startsWith('/api/v1/action/'));
    expect(legacy.sort()).toEqual(['/api/v1/action/export', '/api/v1/action/perform']);
    expect(paths).toEqual(
      expect.arrayContaining(['/api/v1/items', '/api/v1/items/{item_id}', '/api/v1/items/{item_id}/custodian', '/api/v1/actions']),
    );
    const alias = (app.swagger() as { paths: Record<string, { post: Record<string, unknown> }> }).paths['/api/v1/action/perform']?.post;
    expect(alias).toMatchObject({ deprecated: true, operationId: 'performActionDeprecated', security: [{ apiKeyAuth: [] }] });

    for (const [method, url] of [
      ['POST', '/api/v1/item/create'],
      ['GET', '/api/v1/item/fetch'],
      ['PATCH', '/api/v1/item/00000000-0000-0000-0000-000000000000'],
      ['DELETE', '/api/v1/item/00000000-0000-0000-0000-000000000000'],
      ['POST', '/api/v1/item/lifecycle'],
      ['POST', '/api/v1/item/custodian'],
      ['POST', '/api/v1/action/perform/bulk'],
      ['POST', '/api/v1/action/update-status'],
      ['GET', '/api/v1/action/fetch'],
      ['GET', '/api/v1/action/00000000-0000-0000-0000-000000000000/contact-details'],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === 'GET' || method === 'DELETE' ? undefined : {} });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    await app.close();
  }, 30_000);

  // signals-dpg#1149: the routes that answer 422 consent_required say so in the
  // response description, and PATCH /items takes only the fields it edits.
  it('documents consent_required on the 422 of the routes that return it', async () => {
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
    const { buildApp } = await import('@/app');
    const app = await buildApp();
    await app.ready();
    type Op = {
      requestBody?: { content: Record<string, { schema: { properties: Record<string, unknown> } }> };
      responses: Record<string, { description: string; content: Record<string, { schema: Record<string, unknown> }> }>;
    };
    const spec: { paths: Record<string, Record<string, Op>> } = JSON.parse(JSON.stringify(app.swagger()));
    const { paths } = spec;
    for (const [path, method] of [
      ['/api/v1/items', 'post'],
      ['/api/v1/items/{item_id}', 'patch'],
      ['/api/v1/accounts', 'post'],
      ['/api/v1/users', 'post'],
      ['/api/v1/actions/{action_id}', 'patch'],
      ['/api/v1/consent-records', 'post'],
      ['/api/v1/actions', 'post'],
      ['/api/v1/actions/{action_id}/status', 'post'],
      ['/api/v1/admin/participant', 'post'],
    ] as const) {
      const unprocessable = paths[path]?.[method]?.responses['422'];
      expect(unprocessable?.description, `${method} ${path}`).toMatch(/consent_required/i);
      expect(unprocessable?.content['application/problem+json']?.schema).not.toHaveProperty('description');
    }
    const patchBody = paths['/api/v1/items/{item_id}']?.patch?.requestBody?.content['application/merge-patch+json'];
    expect(Object.keys(patchBody?.schema.properties ?? {}).sort()).toEqual(['item_locations', 'item_state']);
    await app.close();
  }, 30_000);

  // signals-dpg#1062, #1176: endpoints the rebuild review marked "retire" are gone.
  it('serves none of the retired endpoints', async () => {
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
    const { buildApp } = await import('@/app');
    const app = await buildApp();
    await app.ready();
    const paths = Object.keys((app.swagger() as { paths: Record<string, unknown> }).paths);
    expect(paths).not.toContain('/api/v1/event/store');
    expect(paths).not.toContain('/api/v1/event/fetch');
    expect(paths).not.toContain('/api/v1/admin/participant/decrypt');
    expect(paths.filter((p) => p.startsWith('/api/auth/'))).toEqual([]);
    // The voice bot's participant route stays.
    expect(paths).toContain('/api/v1/admin/participant');

    for (const [method, url] of [
      ['POST', '/api/v1/event/store'],
      ['GET', '/api/v1/event/fetch'],
      ['POST', '/api/v1/admin/participant/decrypt'],
      ['POST', '/api/auth/sign-in/email'],
    ] as const) {
      const res = await app.inject({ method, url, payload: {} });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    await app.close();
  }, 30_000);

  // signals-dpg#1061: consent moved to /consent-records and /guardian-sign-offs;
  // the old /consent/* routes and the pre-login lookups are gone.
  const REMOVED_CONSENT_ROUTES = [
    ['POST', '/api/v1/consent/accept'],
    ['POST', '/api/v1/consent/profile-accept'],
    ['GET', '/api/v1/consent/status'],
    ['GET', '/api/v1/consent/status-by-identifier?network=blue_dot&email=a%40example.com'],
    ['GET', '/api/v1/consent/profile-status'],
    ['POST', '/api/v1/consent/u18/dob'],
    ['GET', '/api/v1/consent/u18/status'],
    ['POST', '/api/v1/consent/u18/profile-consent/issue'],
    ['POST', '/api/v1/consent/u18/profile-consent/verify'],
    ['POST', '/api/v1/consent/u18/profile-consent/precreate/issue'],
    ['POST', '/api/v1/consent/u18/profile-consent/precreate/verify'],
    ['POST', '/api/v1/consent/u18/profile-consent/finalize'],
    ['POST', '/api/v1/auth/u18-precheck'],
  ] as const;

  it('serves /consent-records, not the old consent routes', async () => {
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
    const { buildApp } = await import('@/app');
    const app = await buildApp();
    await app.ready();
    const paths = Object.keys((app.swagger() as { paths: Record<string, unknown> }).paths);
    expect(paths.filter((p) => p.startsWith('/api/v1/consent/') || p === '/api/v1/auth/u18-precheck')).toEqual([]);
    expect(paths).toEqual(expect.arrayContaining(['/api/v1/consent-records', '/api/v1/guardian-sign-offs']));

    for (const [method, url] of REMOVED_CONSENT_ROUTES) {
      const res = await app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    await app.close();
  }, 30_000);

  it('registers no docs surface when the reference is disabled', async () => {
    // Config is evaluated once at module import time, so exercising a
    // different env value requires resetModules() BEFORE a fresh dynamic
    // import of the app module.
    process.env.API_REFERENCE_ENABLED = 'false';
    vi.resetModules();
    const { buildApp } = await import('@/app');
    const app = await buildApp();
    await app.ready();
    expect((app as { swagger?: unknown }).swagger).toBeUndefined();
    const res = await app.inject({ method: 'GET', url: '/api/reference' });
    expect(res.statusCode).toBe(404);
    await app.close();
    // Restore so later tests (this file or others sharing the process) see
    // the dump env's intended default again.
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
  }, 30_000);
});

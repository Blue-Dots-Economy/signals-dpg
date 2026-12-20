import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { registerRouteAccess, type RouteAccess } from '../route_access.js';

// Sets `config.rbac` before the access hook runs, so invalid shapes can be
// tested without a type cast.
const appWith = (rbac: unknown) => {
  const app = Fastify();
  app.addHook('onRoute', (route) => {
    if (rbac !== undefined) route.config = Object.assign({}, route.config, { rbac });
  });
  registerRouteAccess(app);
  app.register(async (child) => {
    child.get('/probe', async () => ({ ok: true }));
  });
  return app;
};

describe('route access declarations', () => {
  it('refuses to start when a route declares no rule', async () => {
    await expect(appWith(undefined).ready()).rejects.toThrow(
      'route GET /probe has no config.rbac declaration',
    );
  });

  it('refuses to start on an unknown capability', async () => {
    await expect(appWith({ capability: 'profiles.everything' }).ready()).rejects.toThrow(
      'route GET /probe has an invalid config.rbac declaration',
    );
  });

  it('refuses to start on an unknown access kind or extra keys', async () => {
    await expect(appWith({ access: 'anyone' }).ready()).rejects.toThrow('invalid config.rbac');
    await expect(
      appWith({ access: 'public', capability: 'profiles.view' }).ready(),
    ).rejects.toThrow('invalid config.rbac');
  });

  it.each<RouteAccess>([
    { access: 'public' },
    { access: 'peer' },
    { access: 'signed_in' },
    { access: 'service' },
    { capability: 'profiles.view' },
  ])('starts with a valid rule %o', async (rbac) => {
    const app = appWith(rbac);
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(200);
    await app.close();
  });

  it('every route of the real app declares a rule', { timeout: 15_000 }, async () => {
    loadEnv({
      path: fileURLToPath(new URL('../../../scripts/dump_openapi.env', import.meta.url)),
      override: true,
    });
    process.env.API_REFERENCE_ENABLED = 'true';
    vi.resetModules();
    const { buildApp } = await import('../../app.js');
    const app = await buildApp();
    await expect(app.ready()).resolves.toBeDefined();
    await app.close();
  });
});

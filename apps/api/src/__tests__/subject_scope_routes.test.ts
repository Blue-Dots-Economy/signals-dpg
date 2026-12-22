import { describe, it, expect, vi } from 'vitest';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import type { RouteOptions } from 'fastify';

loadEnv({
  path: fileURLToPath(new URL('../../scripts/dump_openapi.env', import.meta.url)),
  override: true,
});

/**
 * A session acting for a child reaches only routes that declare
 * `subject_scope_allowed`. The list is pinned here so that adding a route to it
 * is a reviewed change.
 */
const ALLOWED = ['GET /api/v1/auth/me', 'GET /api/v1/auth/identities', 'POST /api/v1/auth/identities/select'];

describe('routes open to a child-scoped session', () => {
  it('are exactly the reviewed list', { timeout: 15_000 }, async () => {
    const routes: RouteOptions[] = [];
    vi.resetModules();
    vi.doMock('@/plugins/route_access', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@/plugins/route_access')>();
      return {
        ...actual,
        registerRouteAccess: (app: Parameters<typeof actual.registerRouteAccess>[0]) => {
          app.addHook('onRoute', (route) => {
            routes.push(route);
          });
          actual.registerRouteAccess(app);
        },
      };
    });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    await app.ready();

    // Fastify adds a HEAD twin for every GET; it is not a separate decision.
    const allowed = routes
      .filter((r) => r.config?.subject_scope_allowed === true)
      .flatMap((r) => [r.method].flat().map((m) => `${m} ${r.url}`))
      .filter((name) => !name.startsWith('HEAD '));
    expect(allowed.sort()).toEqual([...ALLOWED].sort());

    const names = routes.flatMap((r) => [r.method].flat().map((m) => `${m} ${r.url}`));
    expect(names).toContain('GET /api/v1/items');
    expect(names).toContain('GET /api/v1/item/fetch');

    await app.close();
    vi.doUnmock('@/plugins/route_access');
  });
});

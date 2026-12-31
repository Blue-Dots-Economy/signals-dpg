import { describe, it, expect, vi } from 'vitest';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import type { RouteOptions } from 'fastify';

loadEnv({
  path: fileURLToPath(new URL('../../scripts/dump_openapi.env', import.meta.url)),
  override: true,
});

/**
 * A voice bot (`VOICE_CLIENT_IDS`, #1050) reaches only routes that declare
 * `voice_allowed`. The list is pinned here so that adding a route to it is a
 * reviewed change: each one needs its own caller-set check in
 * `middleware/voice_fence.ts`, or no known caller number
 * (`services/authz/voice_caller_number.ts`), which `enforce` refuses.
 */
const ALLOWED = [
  'GET /api/v1/admin/participant',
  'POST /api/v1/admin/participant',
  'POST /api/v1/action/perform',
  // Kept until the voice rollover ends. They carry no caller number, so
  // `enforce` refuses each one instead of checking a caller set.
  'GET /api/v1/action/fetch',
  'POST /api/v1/action/update-status',
  'POST /api/v1/item/lifecycle',
];

// Refused on voice by the deny-by-default allowlist (#1050 plan §6).
const BLOCKED = [
  'GET /api/v1/actions',
  'GET /api/v1/actions/:action_id',
  'POST /api/v1/items/:item_id/custodian',
  'POST /api/v1/items/:item_id/lifecycle',
  'DELETE /api/v1/items/:item_id',
  'PATCH /api/v1/users/:user_id',
  'PATCH /api/v1/accounts/:account_id',
];

describe('routes open to a voice caller', () => {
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

    const name = (r: RouteOptions) => [r.method].flat().map((m) => `${m} ${r.url}`);
    const allowed = routes
      .filter((r) => r.config?.voice_allowed === true)
      .flatMap(name)
      .filter((n) => !n.startsWith('HEAD '));
    expect(allowed.sort()).toEqual([...ALLOWED].sort());

    const names = routes.flatMap(name);
    for (const blocked of BLOCKED) {
      expect(names).toContain(blocked);
      expect(allowed).not.toContain(blocked);
    }

    // Each allowed route carries the fence last in its preHandler chain.
    for (const route of routes.filter((r) => r.config?.voice_allowed === true)) {
      const chain = [route.preHandler ?? []].flat();
      expect(chain.map((h) => h.name), name(route).join()).toContain('voiceFence');
    }

    // Each `/api/v1/voice` route signs the bot in, then checks the caller, before anything else.
    for (const route of routes.filter((r) => `${r.url}/`.startsWith('/api/v1/voice/'))) {
      expect([route.onRequest ?? []].flat()[0]?.name, name(route).join()).toBe('voiceSignIn');
      expect([route.preValidation ?? []].flat()[0]?.name, name(route).join()).toBe('voiceCaller');
    }

    await app.close();
    vi.doUnmock('@/plugins/route_access');
  });
});

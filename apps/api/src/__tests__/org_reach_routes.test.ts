import { describe, it, expect, vi } from 'vitest';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import type { RouteOptions } from 'fastify';

loadEnv({
  path: fileURLToPath(new URL('../../scripts/dump_openapi.env', import.meta.url)),
  override: true,
});

/**
 * Every route a caller may use for an org (`config.rbac.capability`). Adding one
 * is a reviewed change: it must limit a coordinator to their own profiles through
 * `services/authz/profile_reach.ts` (`assertCustody`, `accountAccess` and the
 * list scopes all end there), with a test that a colleague is refused.
 */
const REACH_CHECKED = [
  'DELETE /api/v1/items/:item_id',
  'GET /api/v1/accounts/:account_id',
  'GET /api/v1/actions',
  'GET /api/v1/actions/:action_id',
  'GET /api/v1/admin/participant',
  'GET /api/v1/aggregator/dashboard',
  'GET /api/v1/aggregator/dashboard/export',
  'GET /api/v1/consent-records',
  'GET /api/v1/consent-records/:consent_record_id',
  'GET /api/v1/items',
  'GET /api/v1/items/:item_id',
  'GET /api/v1/users/:user_id',
  'PATCH /api/v1/accounts/:account_id',
  'PATCH /api/v1/actions',
  'PATCH /api/v1/actions/:action_id',
  'PATCH /api/v1/items/:item_id',
  'PATCH /api/v1/users/:user_id',
  'POST /api/v1/accounts',
  'POST /api/v1/accounts/search',
  'POST /api/v1/actions',
  'POST /api/v1/actions/:action_id/status',
  'POST /api/v1/actions/status-changes',
  'POST /api/v1/admin/participant',
  'POST /api/v1/aggregator/item/verification/attach',
  'POST /api/v1/consent-records',
  'POST /api/v1/items',
  'POST /api/v1/items/:item_id/lifecycle',
  'POST /api/v1/users',
  'POST /api/v1/users/search',
  'PUT /api/v1/items/:item_id/verification',
];

// Reached by a named service or the network service, never by a coordinator.
const SERVICE_ONLY = [
  'POST /api/v1/items/:item_id/custodian',
  'POST /api/v1/network/refetch_schemas',
];

describe('routes that act for an org', () => {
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

    const forOrg = routes
      .filter((r) => r.config?.rbac !== undefined && 'capability' in r.config.rbac)
      .flatMap((r) => [r.method].flat().map((m) => `${m} ${r.url}`))
      .filter((n) => !n.startsWith('HEAD '));
    expect([...new Set(forOrg)].sort()).toEqual([...REACH_CHECKED, ...SERVICE_ONLY].sort());

    await app.close();
    vi.doUnmock('@/plugins/route_access');
  });
});

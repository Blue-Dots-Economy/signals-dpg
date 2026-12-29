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
const ALLOWED = [
  'GET /api/v1/auth/me',
  'GET /api/v1/auth/identities',
  'POST /api/v1/auth/identities/select',
  // Each item, account and action route below filters on the child's identity
  // row; `item/__tests__/subject_scope.integration.test.ts` and
  // `action/__tests__/subject_scope_actions.integration.test.ts` pin that a
  // child never reaches a sibling's or the guardian's other profiles.
  'GET /api/v1/items',
  'GET /api/v1/items/:item_id',
  'POST /api/v1/items',
  'PATCH /api/v1/items/:item_id',
  'POST /api/v1/items/:item_id/lifecycle',
  'DELETE /api/v1/items/:item_id',
  'GET /api/v1/actions',
  'GET /api/v1/actions/:action_id',
  'POST /api/v1/actions',
  'PATCH /api/v1/actions/:action_id',
  'PATCH /api/v1/actions',
  // The deprecated names of the two routes above, until their sunset (#1178).
  'POST /api/v1/actions/:action_id/status',
  'POST /api/v1/actions/status-changes',
  'GET /api/v1/users/:user_id',
  // The deprecated name of the route above, until its sunset (#1175).
  'GET /api/v1/accounts/:account_id',
  // A child session records and reads consent for its own profiles; account
  // consent is refused in the handler (SUBJECT_SCOPE_FORBIDDEN), and every
  // write needs the guardian code from the gate.
  'POST /api/v1/consent-records',
  'GET /api/v1/consent-records',
  'GET /api/v1/consent-records/:consent_record_id',
  // The child signs off their own profile with the guardian's code from the gate.
  'POST /api/v1/guardian-sign-offs',
];

// Older route groups are never opened to a child session.
const LEGACY_PREFIXES = ['/api/v1/item/', '/api/v1/action/', '/api/v1/admin/', '/api/v1/aggregator/'];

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

    expect(allowed.filter((name) => LEGACY_PREFIXES.some((p) => name.split(' ')[1]?.startsWith(p)))).toEqual([]);

    const names = routes.flatMap((r) => [r.method].flat().map((m) => `${m} ${r.url}`));
    expect(names).toContain('POST /api/v1/action/perform');
    expect(names).toContain('PATCH /api/v1/users/:user_id');
    expect(names).toContain('PATCH /api/v1/accounts/:account_id');
    expect(names).toContain('POST /api/v1/items/:item_id/subject');

    await app.close();
    vi.doUnmock('@/plugins/route_access');
  });
});

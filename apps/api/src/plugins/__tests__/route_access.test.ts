import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { config as loadEnv } from 'dotenv';
import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { registerRouteAccess, routeRule, type RouteAccess } from '../route_access.js';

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
    { owner: true, capability: 'profiles.view' },
    { owner: true, capability: 'profiles.view', narrowed_service: true },
    { capability: 'profiles.onboard', narrowed_service: true },
  ])('starts with a valid rule %o', async (rbac) => {
    const app = appWith(rbac);
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/probe' })).statusCode).toBe(200);
    await app.close();
  });

  it.each([
    ['owner false', { owner: false, capability: 'profiles.view' }],
    ['owner without a capability', { owner: true }],
    ['narrowed_service false', { capability: 'profiles.view', narrowed_service: false }],
    ['narrowed_service alone', { narrowed_service: true }],
    ['owner on an access rule', { access: 'signed_in', owner: true }],
    ['narrowed_service on an access rule', { access: 'service', narrowed_service: true }],
    ['an extra key on an owner rule', { owner: true, capability: 'profiles.view', scope: 'x' }],
  ])('refuses to start on %s', async (_label, rbac) => {
    await expect(appWith(rbac).ready()).rejects.toThrow('invalid config.rbac');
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

const requestWith = (rbac: unknown): FastifyRequest =>
  // A partial request: routeRule reads only the route config.
  ({ routeOptions: { config: { rbac } } }) as unknown as FastifyRequest;

describe('routeRule', () => {
  it.each([
    [{ capability: 'profiles.view' }, { capability: 'profiles.view', owner: false, narrowedService: false }],
    [
      { owner: true, capability: 'profiles.view' },
      { capability: 'profiles.view', owner: true, narrowedService: false },
    ],
    [
      { owner: true, capability: 'profiles.view', narrowed_service: true },
      { capability: 'profiles.view', owner: true, narrowedService: true },
    ],
    [
      { capability: 'profiles.onboard', narrowed_service: true },
      { capability: 'profiles.onboard', owner: false, narrowedService: true },
    ],
    [{ access: 'signed_in' }, { owner: false, narrowedService: false }],
  ])('reads %o', (rbac, expected) => {
    expect(routeRule(requestWith(rbac))).toEqual(expected);
  });

  it.each([
    ['no declaration', undefined],
    ['an unknown capability', { capability: 'profiles.everything' }],
    ['mixed keys', { access: 'public', owner: true, capability: 'profiles.view' }],
  ])('gives no capability, owner or narrowed flag for %s', (_label, rbac) => {
    expect(routeRule(requestWith(rbac))).toEqual({ owner: false, narrowedService: false });
  });

  it('gives no capability when the request has no route options', () => {
    expect(routeRule({} as unknown as FastifyRequest)).toEqual({ owner: false, narrowedService: false });
  });
});

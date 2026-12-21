import z from '@dpg/schemas';
import type { FastifyInstance, RouteOptions } from 'fastify';

/**
 * Permissions a route may name. The names follow aggregator-dpg's permission
 * sets where the meaning is the same; the OPA policy maps them to roles.
 */
export const CAPABILITIES = [
  'orgs.onboard',
  'profiles.onboard',
  'profiles.view',
  'profiles.view_pii',
  'profiles.export',
  'profiles.verify',
  'profiles.move',
  'network.administer',
] as const;

/**
 * Who may call a route.
 *
 * - `capability`: a caller acting for an org that holds the permission.
 * - `signed_in`: any authenticated caller (user session, bearer token or API key).
 * - `service`: a service caller only (bearer service token or API key).
 * - `peer`: another Signals instance, through the peer instance guard.
 * - `public`: anyone. The route may still check its own input (a signed logout
 *   token, an OTP) and rate limits apply.
 */
export const RouteAccessSchema = z.union([
  z.object({ capability: z.enum(CAPABILITIES) }).strict(),
  z.object({ access: z.enum(['signed_in', 'service', 'peer', 'public']) }).strict(),
]);

export type RouteAccess = z.infer<typeof RouteAccessSchema>;
export type Capability = (typeof CAPABILITIES)[number];

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Who may call this route; required on every route. */
    rbac?: RouteAccess;
  }
}

/** Routes owned by plugins (API reference, CORS preflight), which declare nothing. */
const isPluginRoute = (url: string, methods: string[]): boolean =>
  url.startsWith('/api/reference') || (url === '*' && methods.every((m) => m === 'OPTIONS'));

/**
 * Checks a route's `config.rbac` declaration.
 *
 * @throws {Error} When the declaration is missing or invalid, so startup fails.
 */
export function assertRouteAccess(route: RouteOptions): void {
  const url = route.url ?? '';
  const methods = [route.method].flat().map(String);
  if (methods.every((m) => m === 'HEAD') || isPluginRoute(url, methods)) return;
  const where = `${methods.join(',')} ${url}`;
  const decl: unknown = route.config?.rbac;
  if (decl === undefined) {
    throw new Error(`route ${where} has no config.rbac declaration`);
  }
  if (!RouteAccessSchema.safeParse(decl).success) {
    throw new Error(`route ${where} has an invalid config.rbac declaration`);
  }
}

/** Refuses to register any later route without a valid access declaration. */
export function registerRouteAccess(app: FastifyInstance): void {
  app.addHook('onRoute', assertRouteAccess);
}

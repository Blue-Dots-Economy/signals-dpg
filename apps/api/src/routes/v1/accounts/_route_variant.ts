import type { AccountParams, UserParams } from '@dpg/schemas';
import { deprecatedRoute, STANDARD_ROUTES_DEPRECATED_AT, STANDARD_ROUTES_SUNSET_AT } from '@/utils/deprecation';

/**
 * The users resource is served at `/users` and, deprecated, at its older name
 * `/accounts` until the aggregator portal and e2e move (signals-dpg#1175).
 * One route plugin serves both; `legacy` picks the older name.
 */
export interface AccountRouteOptions {
  legacy?: boolean;
}

const deprecated = deprecatedRoute({
  deprecatedAt: STANDARD_ROUTES_DEPRECATED_AT,
  sunsetAt: STANDARD_ROUTES_SUNSET_AT,
  successor: '/api/v1/users',
});

/** Tags, operation id and deprecation headers for the route's name. */
export function routeVariant(options: AccountRouteOptions, operation: { current: string; legacy: string }) {
  if (options.legacy === true) {
    return {
      schema: { operationId: operation.legacy, tags: ['accounts'], deprecated: true },
      route: { onRequest: deprecated },
    };
  }
  return { schema: { operationId: operation.current, tags: ['users'] }, route: {} };
}

/** The account id from either form of the path. */
export function accountIdOf(params: AccountParams | UserParams): string {
  return 'user_id' in params ? params.user_id : params.account_id;
}

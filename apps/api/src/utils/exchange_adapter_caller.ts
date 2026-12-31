import type { FastifyRequest } from 'fastify';
import { keycloakConfig } from '@/config';
import { extractBearerToken, verifyKeycloakToken } from '@/utils/keycloak_token';
import { resolveServiceAccount, serviceClientId } from '@/services/auth/service_account';

/**
 * The Exchange Adapter's service organization (`seed_service_users.ts`) and its
 * Keycloak client id: the service path maps a client id to `organization.slug`.
 */
export const EXCHANGE_ADAPTER_ORG_SLUG = 'exchange-adapter';

/**
 * Header the Adapter's token travels in on calls that also carry the user's own
 * credentials (perform), where `Authorization` belongs to the user.
 */
export const EXCHANGE_SERVICE_TOKEN_HEADER = 'x-exchange-service-token';

const verdicts = new WeakMap<FastifyRequest, Promise<boolean>>();

function adapterToken(request: FastifyRequest): string | undefined {
  return (
    extractBearerToken(request.headers[EXCHANGE_SERVICE_TOKEN_HEADER]) ??
    extractBearerToken(request.headers.authorization)
  );
}

async function checkAdapterToken(request: FastifyRequest): Promise<boolean> {
  const token = adapterToken(request);
  if (!token) return false;

  const verified = await verifyKeycloakToken(token);
  if (!verified.ok) {
    // Keycloak being unreachable is not a verdict on the caller: callers decide
    // what an unchecked caller gets.
    if (verified.code === 'KEYCLOAK_UNAVAILABLE') throw new Error(verified.message);
    return false;
  }
  if (serviceClientId(verified.claims) !== EXCHANGE_ADAPTER_ORG_SLUG) return false;
  if (!keycloakConfig.service_client_ids.includes(EXCHANGE_ADAPTER_ORG_SLUG)) return false;

  const account = await resolveServiceAccount(verified.claims, request.log);
  return account.ok;
}

/**
 * True when the request carries a valid Keycloak client-credentials token of
 * the Exchange Adapter, in `x-exchange-service-token` or `Authorization`. The
 * Adapter is never recognised by `x-api-key`. Throws when Keycloak cannot be
 * reached. Checked once per request.
 */
export function isExchangeAdapterCaller(request: FastifyRequest): Promise<boolean> {
  const known = verdicts.get(request);
  if (known) return known;
  const verdict = checkAdapterToken(request);
  verdicts.set(request, verdict);
  return verdict;
}

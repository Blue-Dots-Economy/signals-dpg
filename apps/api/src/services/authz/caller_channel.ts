import type { FastifyRequest } from 'fastify';
import { authConfig } from '@/config';

/**
 * How the request authenticated:
 *
 * - `owner`: a cookie session, the only channel a person has.
 * - `forwarded`: a coordinator token forwarded by a service (`forwarded_user`).
 * - `narrowed`: a service token whose client is in `SERVICE_NARROWED_CLIENT_IDS`.
 * - `service`: any other service token, or an `x-api-key`.
 * - `none`: nothing resolved (auth off, or a route without auth).
 */
export type CallerChannel = 'owner' | 'forwarded' | 'narrowed' | 'service' | 'none';

/**
 * Reads the channel from the fields `auth_middleware` sets. A cookie session
 * sets `request.user` and none of `forwarded_user`, `service_client_id` or
 * `api_key_user_id`, which every other channel sets.
 */
export function callerChannel(request: FastifyRequest): CallerChannel {
  if (request.forwarded_user) return 'forwarded';
  const clientId = request.service_client_id;
  if (clientId !== undefined) {
    return authConfig.service_narrowed_client_ids.includes(clientId) ? 'narrowed' : 'service';
  }
  if (request.api_key_user_id !== undefined) return 'service';
  const userId: unknown = request.user?.id;
  return typeof userId === 'string' && userId !== '' ? 'owner' : 'none';
}

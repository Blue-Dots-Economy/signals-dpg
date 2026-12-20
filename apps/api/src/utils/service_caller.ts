import type { FastifyRequest } from 'fastify';

/**
 * An integrating DPG's machine identity rather than a signed-in person: an
 * `x-api-key` caller, or a Keycloak client-credentials token (the only path
 * that sets `service_client_id`). Not `user.role`: the service
 * marker is `member.role = 'service'`, which `request.user` does not carry.
 */
export function isServiceCaller(request: FastifyRequest): boolean {
  return typeof request.headers['x-api-key'] === 'string' || Boolean(request.service_client_id);
}

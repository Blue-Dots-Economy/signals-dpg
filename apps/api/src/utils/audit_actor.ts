import type { FastifyRequest } from 'fastify';

/**
 * The `updated_by` identity for a write made on behalf of this request: the
 * calling service when a service client made it, else the signed-in account.
 */
export const requestActor = (request: FastifyRequest): string =>
  request.service_client_id !== undefined
    ? `service:${request.service_client_id}`
    : `account:${request.user.id}`;

import type { FastifyRequest } from 'fastify';

/**
 * The `created_by`/`updated_by` identity for a write made on behalf of this
 * request: the verified person where there is one, else the calling service.
 * A forwarded coordinator token runs as its paired service account, but the
 * coordinator is the one acting, so their account is recorded.
 */
export const requestActor = (
  request: Pick<FastifyRequest, 'user' | 'service_client_id' | 'forwarded_user'>,
): string => {
  const coordinator = request.forwarded_user?.user_id;
  if (coordinator !== undefined) return `account:${coordinator}`;
  if (request.service_client_id !== undefined) return `service:${request.service_client_id}`;
  return `account:${request.user.id}`;
};

import type { FastifyReply, FastifyRequest } from 'fastify';
import { coordinatorScope } from '@/services/authz/profile_reach';
import { db } from '@api/db/postgres/drizzle_config';
import {
  findStoredResponse,
  isIdempotencyConflict,
  readIdempotencyKey,
  sendInvalidKey,
  sendStored,
  type IdempotencyRefusal,
  type IdempotencyScope,
} from '@/services/idempotency';

type KeyedHandler<R extends FastifyRequest> = (
  request: R,
  reply: FastifyReply,
  scope: IdempotencyScope | null,
) => Promise<FastifyReply>;

/**
 * Adds Idempotency-Key handling to a create route (docs/standards/api-standard.md,
 * safe retries): a retry is answered from the stored response before the handler
 * runs, and a request that lost a race on the same key answers with the winner's
 * response. The handler stores its response with `saveResponse` inside its own
 * write transaction, and must let an `isIdempotencyConflict` error propagate.
 */
export function withIdempotencyKey<R extends FastifyRequest>(
  // A function when the target is in the path, so one key on two items is two scopes.
  route: string | ((request: R) => string),
  handler: KeyedHandler<R>,
  options: { refusal?: (request: R, reply: FastifyReply) => IdempotencyRefusal } = {},
) {
  // Resolves undefined once the reply is sent, which is what Fastify's typed
  // route handlers accept.
  return async (request: R, reply: FastifyReply): Promise<void> => {
    const coordinator = coordinatorScope(request);
    const read = readIdempotencyKey({
      header: request.headers['idempotency-key'],
      userId: request.user?.id,
      actingOrgId: request.acting_org?.org_id,
      coordinatorId: coordinator.kind === 'coordinator' ? coordinator.coordinator_id : undefined,
      route: typeof route === 'string' ? route : route(request),
      body: request.body,
    });
    const refuse = options.refusal?.(request, reply);
    if (!read.ok) {
      sendInvalidKey(reply, refuse);
      return;
    }
    const scope = read.scope;
    const stored = scope
      ? sendStored(reply, await findStoredResponse(db, scope), refuse)
      : undefined;
    if (stored) return;
    try {
      await handler(request, reply, scope);
    } catch (err) {
      const winner =
        scope && isIdempotencyConflict(err)
          ? sendStored(reply, await findStoredResponse(db, scope), refuse)
          : undefined;
      if (winner) return;
      throw err;
    }
  };
}

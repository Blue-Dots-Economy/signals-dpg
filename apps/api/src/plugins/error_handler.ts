import type { FastifyError, FastifyInstance } from 'fastify';
import { sendProblem } from '@/utils/problem';

/** The status as a number when it is a 4xx or 5xx. Fastify also takes one given as text. */
function errorStatus(status: unknown): number | undefined {
  const code = typeof status === 'string' ? Number(status) : status;
  return typeof code === 'number' && code >= 400 && code <= 599 ? code : undefined;
}

/**
 * Answers an unexpected error on a route without its own `errorHandler` with
 * the standard 500, logged once. Register it before the routes.
 *
 * A 4xx is rethrown to Fastify's default handler, because callers read those
 * bodies. An error that carries a 5xx status is unexpected too: no route
 * throws one on purpose, and the status may be an upstream service's.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler<Partial<FastifyError> & { status?: unknown }>(async (error, request, reply) => {
    // The order Fastify takes the status in. Anything can be thrown, so `error` may be null.
    const status = errorStatus(error?.statusCode) ?? errorStatus(error?.status) ?? errorStatus(reply.statusCode) ?? 500;
    if (status < 500) throw error;

    request.log.error({ err: error }, 'request failed unexpectedly');
    // The route's schema may describe another 500, or none.
    reply.serializer(JSON.stringify);
    return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'The request could not be completed.');
  });
}

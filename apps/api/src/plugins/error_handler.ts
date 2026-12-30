import type { FastifyError, FastifyInstance } from 'fastify';
import { sendProblem } from '@/utils/problem';

const isErrorStatus = (status: unknown): status is number =>
  typeof status === 'number' && status >= 400 && status <= 599;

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
    // The order Fastify takes the status in. Anything can be thrown, so `error` may not be an object.
    const status = [error?.statusCode, error?.status, reply.statusCode].find(isErrorStatus) ?? 500;
    if (status < 500) throw error;

    request.log.error({ err: error }, 'request failed unexpectedly');
    // The route's schema may describe another 500, or none.
    reply.serializer(JSON.stringify);
    return sendProblem(request, reply, 500, 'INTERNAL_ERROR', 'The request could not be completed.');
  });
}

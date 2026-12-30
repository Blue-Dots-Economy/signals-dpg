/**
 * Request log lines without query strings, which can hold personal data.
 *
 * @module @api/request_log
 */

import { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import { requestIdOptions } from './request_id';

const pathOf = (url: string): string => url.split('?', 1)[0];

class PathOnlyLogController extends LogController {
  override routeNotFound(request: FastifyRequest, _reply: FastifyReply): void {
    request.log.info(`Route ${request.method}:${pathOf(request.url)} not found`);
  }
}

/** Fastify server options that log a request's path and never its query string. */
export const requestLogOptions = {
  logger: {
    serializers: {
      // Fastify's default, with the path in place of the full address.
      req: (request: FastifyRequest) => ({
        method: request.method,
        url: pathOf(request.url),
        host: request.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort,
      }),
    },
  },
  logController: new PathOnlyLogController({ requestIdLogLabel: requestIdOptions.requestIdLogLabel }),
};

import { STATUS_CODES } from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { PROBLEM_TYPE_BASE, type ProblemDetails, type ProblemError } from '@dpg/schemas';

/**
 * Sends an RFC 9457 problem details body (docs/standards/api-standard.md, G3).
 * `error` is the upper-case code callers already branch on; `code` is its
 * snake_case form and names the docs page in `type`. `request_id` is the id
 * echoed in the `x-request-id` response header.
 */
export function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  error: string,
  message: string,
  errors?: ProblemError[],
): FastifyReply {
  const code = error.toLowerCase();
  const body: ProblemDetails & { errors?: ProblemError[] } = {
    type: `${PROBLEM_TYPE_BASE}${code}`,
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail: message,
    code,
    request_id: request.id,
    error,
    message,
    ...(errors === undefined || errors.length === 0 ? {} : { errors }),
  };
  return reply.code(status).type('application/problem+json').send(body);
}

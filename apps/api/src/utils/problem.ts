import type { FastifyReply, FastifyRequest } from 'fastify';
import { PROBLEM_TYPE_BASE, type ProblemDetails } from '@dpg/schemas';

/**
 * Sends an RFC 9457 problem details body (docs/standards/api-standard.md, G3).
 * `code` is snake_case and names the docs page in `type`; `request_id` is the
 * id echoed in the `x-request-id` response header.
 */
export function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  problem: { status: number; code: string; title: string; detail: string },
): FastifyReply {
  const body: ProblemDetails = {
    type: `${PROBLEM_TYPE_BASE}${problem.code}`,
    title: problem.title,
    status: problem.status,
    detail: problem.detail,
    code: problem.code,
    request_id: request.id,
  };
  return reply.code(problem.status).type('application/problem+json').send(body);
}

import { STATUS_CODES } from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { PROBLEM_TYPE_BASE } from '@dpg/schemas';
import type { ConsentRefusal } from '@/services/consent/create_consent_record';

/** Sends a consent refusal as problem details; `current_version` rides along on a stale version. */
export function sendConsentProblem(request: FastifyRequest, reply: FastifyReply, refusal: ConsentRefusal): FastifyReply {
  const code = refusal.error.toLowerCase();
  return reply
    .code(refusal.status)
    .type('application/problem+json')
    .send({
      type: `${PROBLEM_TYPE_BASE}${code}`,
      title: STATUS_CODES[refusal.status] ?? 'Error',
      status: refusal.status,
      detail: refusal.message,
      code,
      request_id: request.id,
      error: refusal.error,
      message: refusal.message,
      ...(refusal.current_version === undefined ? {} : { current_version: refusal.current_version }),
    });
}

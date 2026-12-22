import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { GetItemParams, ProblemOrLegacyResponse, ProblemResponse } from '@dpg/schemas';
import { minorSessionsGate } from '@/services/auth/minor_sessions';
import { resolveCaller } from '@/services/authz/caller';
import { assignProfileToChild, type AssignProfileToChildResult } from '@/services/items/assign_subject';
import { sendProblem } from '@/utils/problem';

const AssignBody = z.object({
  /** A child row on the guardian's account (`GET /auth/identities`). */
  identity_id: z.uuid(),
});

const AssignResponse = z.object({ item_id: z.string(), identity_id: z.string() });

type AssignRequest = FastifyRequest<{ Params: GetItemParams; Body: z.infer<typeof AssignBody> }>;
type Refused = Extract<AssignProfileToChildResult, { ok: false }>['code'];

const REFUSALS: Record<Refused, { status: 404 | 409; message: string }> = {
  ITEM_NOT_FOUND: { status: 404, message: 'Item not found.' },
  IDENTITY_NOT_FOUND: { status: 404, message: 'No such child on this account.' },
  NOT_A_MINOR_PROFILE: { status: 409, message: "Only a child's profile can be assigned to a child." },
  ITEM_RETIRED: { status: 409, message: 'A retired profile cannot be assigned.' },
  PROFILE_ALREADY_ASSIGNED: { status: 409, message: 'This profile is already assigned to a child.' },
  SUBJECT_CONTACT_MISMATCH: { status: 409, message: "This profile is about someone with a different phone number or email." },
};

/**
 * POST /api/v1/items/{item_id}/subject: the guardian assigns one of their
 * minor profiles to one of their children, so it shows in that child's
 * session. Set once; the signed-in guardian only, never an org and never a
 * child's own session.
 */
export const assign_subject: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '/:item_id/subject',
    config: { rbac: { access: 'signed_in' } },
    schema: {
      operationId: 'assignItemSubject',
      tags: ['items'],
      summary: "Assign a child's profile to one of the guardian's children",
      security: [{ sessionAuth: [] }],
      params: GetItemParams,
      body: AssignBody,
      response: {
        200: AssignResponse,
        400: ProblemOrLegacyResponse,
        401: ProblemOrLegacyResponse,
        403: ProblemResponse,
        404: ProblemResponse,
        409: ProblemResponse,
      },
    },
    handler: assignSubjectHandler,
  });
};

async function assignSubjectHandler(request: AssignRequest, reply: FastifyReply) {
  const gate = minorSessionsGate();
  if (!gate.ok) return sendProblem(request, reply, 403, gate.code, gate.message);
  const caller = resolveCaller(request);
  // `session_subject` marks the browser session: never a service, api-key or forwarded caller.
  if (caller.kind !== 'owner' || !request.session_subject || request.subject_scope) {
    return sendProblem(request, reply, 403, 'GUARDIAN_ONLY', 'Only the parent or guardian can assign a profile.');
  }
  const result = await assignProfileToChild({
    itemId: request.params.item_id,
    identityId: request.body.identity_id,
    guardianId: caller.account_id,
    actor: `account:${caller.account_id}`,
  });
  if (!result.ok) {
    const refusal = REFUSALS[result.code];
    return sendProblem(request, reply, refusal.status, result.code, refusal.message);
  }
  return reply.code(200).send({ item_id: request.params.item_id, identity_id: request.body.identity_id });
}

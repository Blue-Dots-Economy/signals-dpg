import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { STATUS_CODES } from 'node:http';
import z, { PROBLEM_TYPE_BASE, ProblemDetails, ProblemOrLegacyResponse } from '@dpg/schemas';
import { attachVerification, type AttachOutcome } from '@/services/verification/attach';
import { sendProblem } from '@/utils/problem';
import { requestActor } from '@/utils/audit_actor';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import type { IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';

const AttachBody = z
  .object({
    item_id: z.uuid(),
    source: z.enum(['individual', 'bulk_upload']),
    upload_id: z.string().min(1).nullable().optional(),
    signed_record: z.record(z.string(), z.unknown()).optional(),
    verify: z
      .record(z.string(), z.string().min(1))
      .optional()
      .describe('Details newly ticked in this save, each with the hash of the value the coordinator saw.'),
    revoke: z.array(z.string().min(1)).optional().describe('Ticked details to untick in this save.'),
  })
  .refine((b) => (b.source === 'bulk_upload') === Boolean(b.upload_id), {
    message: 'upload_id is required for bulk_upload and not allowed otherwise',
  });

const AttachSuccess = z.object({
  record_id: z.string(),
  item_id: z.uuid(),
  status: z.enum(['pending', 'verified']),
  verified_at: z.iso.datetime().describe('Time of this save.'),
  verified_by: z.string(),
  superseded_record_id: z.string().nullable().meta({ deprecated: true }),
  signed: z.boolean().describe('This save stored a new signed record.'),
  verified_fields: z.array(z.string()).describe('Names of the ticked details after this save.'),
  version: z.number().int().describe('Version of the verification row after this save.'),
});

const changedFields = { changed_fields: z.array(z.string()).optional() };
const AttachProblem = ProblemDetails.extend(changedFields);
const AttachProblemOrLegacy = ProblemOrLegacyResponse.extend(changedFields);

type AttachRequest = FastifyRequest<{ Body: z.infer<typeof AttachBody> }>;

/**
 * POST /api/v1/aggregator/item/verification/attach: saves the coordinator's
 * ticks and revokes on a profile and, when the save leaves it Verified, the
 * record Sunbird RC signed. The coordinator is always the acting organisation.
 */
export const aggregator_verification_attach: FastifyPluginAsync = async (app) => {
  app.route({
    url: '/item/verification/attach',
    config: { rbac: { capability: 'profiles.verify' } },
    method: 'POST',
    schema: {
      tags: ['aggregator'],
      headers: IdempotencyHeaders,
      body: AttachBody,
      response: {
        200: AttachSuccess,
        201: AttachSuccess,
        400: AttachProblemOrLegacy,
        403: ProblemOrLegacyResponse,
        404: AttachProblem,
        409: AttachProblem,
        422: AttachProblemOrLegacy,
        503: AttachProblem,
      },
    },
    handler: withIdempotencyKey('aggregator.verification.attach', attachHandler),
  });
};

async function attachHandler(request: AttachRequest, reply: FastifyReply, idemScope: IdempotencyScope | null) {
  const acting = request.acting_org;
  if (acting?.org_type !== 'aggregator') {
    return sendProblem(request, reply, 403, 'ACTING_ORG_TYPE_NOT_ALLOWED', 'an aggregator acting organisation is required');
  }
  const body = request.body;
  const outcome = await attachVerification({
    actor: requestActor(request),
    actingOrgId: acting.org_id,
    itemId: body.item_id,
    source: body.source,
    uploadId: body.upload_id ?? null,
    signedRecord: body.signed_record ?? null,
    verify: body.verify,
    revoke: body.revoke,
    idempotency: idemScope,
  });
  if (!outcome.ok) {
    request.log.info({ operation: 'aggregator.verification.attach', item_id: body.item_id, outcome: outcome.error });
    return sendAttachProblem(request, reply, outcome);
  }
  request.log.info({
    operation: 'aggregator.verification.attach',
    item_id: body.item_id,
    record_id: outcome.body.record_id,
    created: outcome.created,
    source: body.source,
  });
  if (outcome.created) {
    await invalidateItemFetchCache(outcome.network, outcome.domain).catch((err: unknown) =>
      request.log.error({ err, item_id: body.item_id }, 'item fetch cache sweep failed after verification attach')
    );
  }
  return reply.code(outcome.created ? 201 : 200).send(outcome.body);
}

type AttachFailure = Extract<AttachOutcome, { ok: false }>;

/** Sends a refused save as problem details; `changed_fields` names the details behind a 409 or 422. */
function sendAttachProblem(request: FastifyRequest, reply: FastifyReply, failure: AttachFailure): FastifyReply {
  const code = failure.error.toLowerCase();
  return reply
    .code(failure.status)
    .type('application/problem+json')
    .send({
      type: `${PROBLEM_TYPE_BASE}${code}`,
      title: STATUS_CODES[failure.status] ?? 'Error',
      status: failure.status,
      detail: failure.message,
      code,
      request_id: request.id,
      error: failure.error,
      message: failure.message,
      ...(failure.changed_fields ? { changed_fields: failure.changed_fields } : {}),
    });
}

export default aggregator_verification_attach;

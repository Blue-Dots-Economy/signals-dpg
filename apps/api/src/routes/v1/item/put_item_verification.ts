import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { GetItemParams, ProblemOrLegacyResponse, ProblemResponse, ProblemWithErrors } from '@dpg/schemas';
import { attachVerification, type AttachOutcome } from '@/services/verification/attach';
import { requestActor } from '@/utils/audit_actor';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { sendProblem } from '@/utils/problem';
import type { IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';

export const VerificationBody = z
  .object({
    source: z.enum(['individual', 'bulk_upload']),
    upload_id: z.string().min(1).nullable().optional(),
    signed_record: z.record(z.string(), z.unknown()),
  })
  .refine((b) => (b.source === 'bulk_upload') === Boolean(b.upload_id), {
    message: 'upload_id is required for bulk_upload and not allowed otherwise',
  });
export type VerificationBody = z.infer<typeof VerificationBody>;

export const VerificationStored = z.object({
  record_id: z.string(),
  item_id: z.uuid(),
  status: z.enum(['pending', 'verified']),
  verified_at: z.iso.datetime(),
  verified_by: z.string(),
  superseded_record_id: z.string().nullable().meta({ deprecated: true }),
  signed: z.boolean().describe('This save stored a new signed record.'),
  verified_fields: z.array(z.string()).describe('Names of the ticked details after this save.'),
  version: z.number().int().describe('Version of the verification row after this save.'),
});

const PutVerificationParams = GetItemParams.extend({ item_id: z.uuid() });
type PutVerificationRequest = FastifyRequest<{ Params: z.infer<typeof PutVerificationParams>; Body: VerificationBody }>;

export type StoreVerificationResult =
  | { ok: true; created: boolean; body: z.infer<typeof VerificationStored> }
  | { ok: false; refusal: Extract<AttachOutcome, { ok: false }> }
  | { ok: false; refusal: null };

/**
 * Stores a record Sunbird RC signed as the profile's active verification. The
 * previous active record is kept and marked inactive, never overwritten. The
 * coordinator is always the acting organisation, never the body. A `null`
 * refusal means the caller is not acting for an aggregator.
 */
export async function storeVerification(
  request: FastifyRequest,
  itemId: string,
  body: VerificationBody,
  idemScope: IdempotencyScope | null,
): Promise<StoreVerificationResult> {
  const acting = request.acting_org;
  if (acting?.org_type !== 'aggregator') return { ok: false, refusal: null };
  const outcome = await attachVerification({
    actor: requestActor(request),
    actingOrgId: acting.org_id,
    itemId,
    source: body.source,
    uploadId: body.upload_id ?? null,
    signedRecord: body.signed_record,
    idempotency: idemScope,
  });
  if (!outcome.ok) {
    request.log.info({ operation: 'item.verification.put', item_id: itemId, outcome: outcome.error });
    return { ok: false, refusal: outcome };
  }
  request.log.info({
    operation: 'item.verification.put',
    item_id: itemId,
    record_id: outcome.body.record_id,
    created: outcome.created,
    source: body.source,
  });
  if (outcome.created) {
    await invalidateItemFetchCache(outcome.network, outcome.domain).catch((err: unknown) =>
      request.log.error({ err, item_id: itemId }, 'item fetch cache sweep failed after storing a verification')
    );
  }
  return { ok: true, created: outcome.created, body: outcome.body };
}

/**
 * PUT /api/v1/items/{item_id}/verification (signals-dpg#1180): stores the
 * profile's verification. 201 when a new record is stored, 200 when the same
 * signed record is sent again. A refusal for changed fields names each field
 * in `errors[]`.
 */
export const put_item_verification: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'PUT',
    url: '/:item_id/verification',
    config: { rbac: { capability: 'profiles.verify' } },
    schema: {
      operationId: 'putItemVerification',
      tags: ['items'],
      summary: "Store a profile's signed verification",
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      params: PutVerificationParams,
      body: VerificationBody,
      response: {
        200: VerificationStored,
        201: VerificationStored,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ProblemResponse,
        409: ProblemWithErrors,
        422: ProblemWithErrors,
        503: ProblemResponse,
      },
    },
    handler: withIdempotencyKey(
      (request: PutVerificationRequest) => `items.verification.put:${request.params.item_id}`,
      putHandler,
    ),
  });
};

async function putHandler(request: PutVerificationRequest, reply: FastifyReply, idemScope: IdempotencyScope | null) {
  const result = await storeVerification(request, request.params.item_id, request.body, idemScope);
  if (result.ok) return reply.code(result.created ? 201 : 200).send(result.body);
  if (!result.refusal) {
    return sendProblem(request, reply, 403, 'ACTING_ORG_TYPE_NOT_ALLOWED', 'an aggregator acting organisation is required');
  }
  const { status, error, message, changed_fields } = result.refusal;
  const errors = (changed_fields ?? []).map((field) => ({ code: 'field_changed', pointer: `/item_state/${field}` }));
  return sendProblem(request, reply, status, error, message, errors);
}

export default put_item_verification;

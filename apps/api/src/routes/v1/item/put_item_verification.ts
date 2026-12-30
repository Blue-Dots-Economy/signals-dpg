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
import { checkProfileReach, coordinatorScope } from '@/services/authz/profile_reach';

export const VerificationFields = z.object({
  source: z.enum(['individual', 'bulk_upload']),
  upload_id: z.string().min(1).nullable().optional(),
  verify: z
    .record(z.string(), z.string().min(1))
    .optional()
    .describe('Details newly ticked in this save, each with the hash of the value the coordinator saw.'),
  revoke: z.array(z.string().min(1)).optional().describe('Ticked details to untick in this save.'),
  signed_record: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('The record Sunbird RC signed, sent only when this save leaves the profile Verified and it needs signing.'),
});

export const uploadIdMatchesSource = [
  (b: { source: string; upload_id?: string | null }) => (b.source === 'bulk_upload') === Boolean(b.upload_id),
  { message: 'upload_id is required for bulk_upload and not allowed otherwise' },
] as const;

export const VerificationBody = VerificationFields.refine(...uploadIdMatchesSource);
export type VerificationBody = z.infer<typeof VerificationBody>;

export const VerificationStored = z.object({
  record_id: z.string(),
  item_id: z.uuid(),
  status: z.enum(['pending', 'verified']),
  verified_at: z.iso.datetime().describe('Time the verification last changed; a save that changes nothing returns the stored time.'),
  verified_by: z.string().describe('The coordinator who verified, or the organisation when the call names no coordinator.'),
  superseded_record_id: z.string().nullable().meta({ deprecated: true }).describe('Always null: one verification row per profile is updated in place.'),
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
 * verifier is the coordinator the call names (the organisation when it names
 * none), never the body. A `null`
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
  const scope = coordinatorScope(request);
  const outcome = await attachVerification({
    actor: requestActor(request),
    verifiedBy: scope.kind === 'coordinator' ? scope.coordinator_id : acting.org_id,
    reaches: (profile) => checkProfileReach({ org_id: acting.org_id, scope }, profile, request.log),
    itemId,
    source: body.source,
    uploadId: body.upload_id ?? null,
    signedRecord: body.signed_record ?? null,
    verify: body.verify,
    revoke: body.revoke,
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
    changed: outcome.changed,
    source: body.source,
  });
  if (outcome.changed) {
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
  if (result.ok && result.created) {
    return reply.code(201).header('location', `/api/v1/items/${request.params.item_id}/verification`).send(result.body);
  }
  if (result.ok) return reply.code(200).send(result.body);
  if (!result.refusal) {
    return sendProblem(request, reply, 403, 'ACTING_ORG_TYPE_NOT_ALLOWED', 'an aggregator acting organisation is required');
  }
  const { status, error, message, changed_fields } = result.refusal;
  const fieldCode = error === 'DETAILS_CHANGED' ? 'field_changed' : error.toLowerCase();
  const errors = (changed_fields ?? []).map((field) => ({ code: fieldCode, pointer: `/item_state/${field}` }));
  return sendProblem(request, reply, status, error, message, errors);
}

export default put_item_verification;

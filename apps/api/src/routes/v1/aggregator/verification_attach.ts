import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import z from '@dpg/schemas';
import { attachVerification } from '@/services/verification/attach';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { db } from '@api/db/postgres/drizzle_config';
import {
  findStoredResponse,
  isIdempotencyConflict,
  readIdempotencyKey,
  sendInvalidKey,
  sendStored,
} from '@/services/idempotency';
import { IdempotencyHeaders } from '@/services/idempotency_headers';

const AttachBody = z
  .object({
    item_id: z.uuid(),
    source: z.enum(['individual', 'bulk_upload']),
    upload_id: z.string().min(1).nullable().optional(),
    signed_record: z.record(z.string(), z.unknown()),
  })
  .refine((b) => (b.source === 'bulk_upload') === Boolean(b.upload_id), {
    message: 'upload_id is required for bulk_upload and not allowed otherwise',
  });

const AttachSuccess = z.object({
  record_id: z.string(),
  item_id: z.uuid(),
  status: z.literal('verified'),
  verified_at: z.iso.datetime(),
  verified_by: z.string(),
  superseded_record_id: z.string().nullable(),
});

const AttachError = z.object({
  error: z.string(),
  message: z.string(),
  changed_fields: z.array(z.string()).optional(),
});

type AttachRequest = FastifyRequest<{ Body: z.infer<typeof AttachBody> }>;

/**
 * POST /api/v1/aggregator/item/verification/attach: stores a record Sunbird RC
 * signed as the profile's active verification. The coordinator is always the
 * acting organisation, never the body.
 */
export const aggregator_verification_attach: FastifyPluginAsync = async (app) => {
  app.route({
    url: '/item/verification/attach',
    method: 'POST',
    schema: {
      tags: ['aggregator'],
      headers: IdempotencyHeaders,
      body: AttachBody,
      response: { 200: AttachSuccess, 201: AttachSuccess, 400: AttachError, 403: AttachError, 404: AttachError, 409: AttachError, 422: AttachError, 503: AttachError },
    },
    handler: attachHandler,
  });
};

async function attachHandler(request: AttachRequest, reply: FastifyReply) {
  const acting = request.acting_org;
  if (acting?.org_type !== 'aggregator') {
    return reply.code(403).send({ error: 'ACTING_ORG_TYPE_NOT_ALLOWED', message: 'an aggregator acting organisation is required' });
  }
  const body = request.body;
  const idem = readIdempotencyKey({
    header: request.headers['idempotency-key'],
    userId: request.user?.id,
    actingOrgId: acting.org_id,
    route: 'aggregator.verification.attach',
    body,
  });
  if (!idem.ok) return sendInvalidKey(reply);
  const idemScope = idem.scope;
  if (idemScope) {
    const replayed = sendStored(reply, await findStoredResponse(db, idemScope));
    if (replayed) return replayed;
  }
  let outcome;
  try {
    outcome = await attachVerification({
      actingOrgId: acting.org_id,
      itemId: body.item_id,
      source: body.source,
      uploadId: body.upload_id ?? null,
      signedRecord: body.signed_record,
      idempotency: idemScope,
    });
  } catch (err) {
    // A concurrent request with the same key committed first; this one rolled back.
    if (idemScope && isIdempotencyConflict(err)) {
      const stored = sendStored(reply, await findStoredResponse(db, idemScope));
      if (stored) return stored;
    }
    throw err;
  }
  if (!outcome.ok) {
    request.log.info({ operation: 'aggregator.verification.attach', item_id: body.item_id, outcome: outcome.error });
    const { status, ...error } = outcome;
    return reply.code(status).send(error);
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

export default aggregator_verification_attach;

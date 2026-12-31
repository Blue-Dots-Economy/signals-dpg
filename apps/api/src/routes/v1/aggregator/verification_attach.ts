import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z from '@dpg/schemas';
import type { IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { deprecatedRoute, STANDARD_ROUTES_DEPRECATED_AT, STANDARD_ROUTES_SUNSET_AT } from '@/utils/deprecation';
import { storeVerification, uploadIdMatchesSource, VerificationBody, VerificationFields, VerificationStored } from '../item/put_item_verification.js';

const AttachBody = VerificationFields.extend({ item_id: z.uuid() }).refine(...uploadIdMatchesSource);

const AttachError = z.object({
  error: z.string(),
  message: z.string(),
  changed_fields: z.array(z.string()).optional(),
});

type AttachRequest = FastifyRequest<{ Body: z.infer<typeof AttachBody> }>;

// Replaced by PUT /api/v1/items/{item_id}/verification; kept until the
// aggregator portal calls the new route (signals-dpg#1180, aggregator-dpg#1309).
const deprecated = deprecatedRoute({
  deprecatedAt: STANDARD_ROUTES_DEPRECATED_AT,
  sunsetAt: STANDARD_ROUTES_SUNSET_AT,
  successor: '/api/v1/items/{item_id}/verification',
});

/**
 * POST /api/v1/aggregator/item/verification/attach: the older form of
 * `PUT /api/v1/items/{item_id}/verification`, with the item id in the body and
 * the `{ error, message, changed_fields }` refusal body.
 */
export const aggregator_verification_attach: FastifyPluginAsyncZod = async (app) => {
  app.route({
    url: '/item/verification/attach',
    config: { rbac: { capability: 'profiles.verify' } },
    method: 'POST',
    onRequest: deprecated,
    schema: {
      tags: ['aggregator'],
      deprecated: true,
      headers: IdempotencyHeaders,
      body: AttachBody,
      response: { 200: VerificationStored, 201: VerificationStored, 400: AttachError, 403: AttachError, 404: AttachError, 409: AttachError, 422: AttachError, 503: AttachError },
    },
    handler: withIdempotencyKey('aggregator.verification.attach', attachHandler),
  });
};

async function attachHandler(request: AttachRequest, reply: FastifyReply, idemScope: IdempotencyScope | null) {
  const { item_id, ...rest } = request.body;
  const body: VerificationBody = rest;
  const result = await storeVerification(request, item_id, body, idemScope);
  if (result.ok) return reply.code(result.created ? 201 : 200).send(result.body);
  if (!result.refusal) {
    return reply.code(403).send({ error: 'ACTING_ORG_TYPE_NOT_ALLOWED', message: 'an aggregator acting organisation is required' });
  }
  const { status, ...error } = result.refusal;
  return reply.code(status).send(error);
}

export default aggregator_verification_attach;

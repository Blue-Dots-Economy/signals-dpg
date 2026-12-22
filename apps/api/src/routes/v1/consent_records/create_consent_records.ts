import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  ConsentProblemResponse,
  CreateConsentRecordBody,
  CreateConsentRecordsBody,
  CreatedConsentRecord,
  CreatedConsentRecordsBatch,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { resolveCaller } from '@/services/authz/caller';
import {
  createConsentRecord,
  type ConsentRecorded,
  type ConsentRefusal,
  type ConsentWriteContext,
} from '@/services/consent/create_consent_record';
import { serialiseConsentRecord } from '@/services/consent/serialise_consent_record';
import { isIdempotencyConflict, saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { publishItemEvent } from '@/utils/publish_item_event';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler } from '../accounts/_account_access';
import { sendConsentProblem } from './_consent_problem';

type CreateRequest = FastifyRequest<{ Body: CreateConsentRecordsBody }>;

const refuse = (request: FastifyRequest, reply: FastifyReply) => (status: number, error: string, message: string) =>
  sendProblem(request, reply, status, error, message);

/**
 * POST /api/v1/consent-records (C1, signals-dpg#1061): record consent given or
 * withdrawn. An object body records one (`201`); an array answers `200` with a
 * result per entry. The server picks the variant and actor and refuses a
 * version that is not the current one.
 */
export const create_consent_records: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '',
    config: { rbac: { owner: true, capability: 'profiles.onboard' }, subject_scope_allowed: true },
    schema: {
      operationId: 'createConsentRecords',
      tags: ['consent'],
      summary: 'Record consent, or a batch of consents',
      description:
        'An object body records one consent (`201`, or a problem). An array of up to 100 answers `200` with a result per entry. ' +
        'A version other than the current one is refused with `409 consent_version_stale` and `current_version`. ' +
        'A withdrawal (`decision: withdrawn`) is a new record; withdrawing profile consent pauses the profile.',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      body: CreateConsentRecordsBody,
      response: {
        200: CreatedConsentRecordsBatch,
        201: CreatedConsentRecord,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ConsentProblemResponse,
        409: ConsentProblemResponse,
        422: ConsentProblemResponse,
        428: PreconditionRequiredResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    preSerialization: async (_request, reply, payload) => {
      if (reply.getHeader('idempotent-replayed') === 'true' && reply.statusCode === 201) {
        const replayed = CreatedConsentRecord.safeParse(payload);
        if (replayed.success) reply.header('location', `/api/v1/consent-records/${replayed.data.consent_record_id}`);
      }
      return payload;
    },
    handler: withIdempotencyKey<CreateRequest>('consent_records.create', createHandler, { refusal: refuse }),
  });
};

/** One entry: validate, record, then publish what changed once committed. */
async function recordOne(entry: unknown, ctx: ConsentWriteContext): Promise<ConsentRecorded | ConsentRefusal> {
  const parsed = CreateConsentRecordBody.safeParse(entry);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: 'VALIDATION_FAILED',
      message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    };
  }
  let outcome: ConsentRecorded | ConsentRefusal;
  try {
    outcome = await createConsentRecord(parsed.data, ctx);
  } catch (err) {
    ctx.log.error({ err }, 'recording consent failed');
    return { ok: false, status: 500, error: 'CONSENT_WRITE_FAILED', message: 'Consent could not be recorded.' };
  }
  if (outcome.ok && outcome.changed) {
    const changed = outcome.changed;
    // After commit: the search index and the item caches follow the new lifecycle.
    await Promise.all([
      publishItemEvent({ ...changed, op: 'upsert' }, ctx.log),
      invalidateItemFetchCache(changed.item_network, changed.item_domain).catch((err: unknown) =>
        ctx.log.warn({ err }, 'cache invalidation after a consent change failed'),
      ),
    ]);
  }
  return outcome;
}

const created = (outcome: ConsentRecorded): CreatedConsentRecord => ({
  ...serialiseConsentRecord(outcome.row, false),
  ...(outcome.message === undefined ? {} : { message: outcome.message }),
});

/**
 * The ledger's actor: the service for any service token, including a forwarded
 * coordinator's (the coordinator is not a Signals account; their id is in the
 * request log), else the signed-in account.
 */
export const ledgerActor = (request: Pick<FastifyRequest, 'user' | 'service_client_id'>): string =>
  request.service_client_id === undefined ? `account:${request.user.id}` : `service:${request.service_client_id}`;

async function createHandler(request: CreateRequest, reply: FastifyReply, scope: IdempotencyScope | null) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendProblem(request, reply, 400, 'MISSING_ACTING_ORG', 'x-acting-org-id is required for a service caller.');
  }
  const ctx: ConsentWriteContext = {
    caller,
    actor: ledgerActor(request),
    guardianApproved: request.guardian_approved === true,
    idempotencyKey: scope?.key ?? null,
    log: request.log,
  };

  // The rows are committed before the answer is stored; a lost race on the key
  // propagates so the winner's answer is replayed, any other failure is logged.
  const store = async (status: number, body: unknown) => {
    try {
      await saveResponse(db, scope, status, body);
    } catch (err) {
      if (isIdempotencyConflict(err)) throw err;
      request.log.error({ err }, 'storing the idempotent answer for POST /consent-records failed');
    }
  };

  const body = request.body;
  if (!Array.isArray(body)) {
    const outcome = await recordOne(body, ctx);
    if (!outcome.ok) return sendConsentProblem(request, reply, outcome);
    const answer = created(outcome);
    await store(201, answer);
    return reply.code(201).header('location', `/api/v1/consent-records/${answer.consent_record_id}`).send(answer);
  }

  // Sequential: entries such as terms then profile consent depend on the ones before.
  const results: CreatedConsentRecordsBatch['results'] = [];
  for (const [index, entry] of body.entries()) {
    const outcome = await recordOne(entry, ctx); // NOSONAR typescript:S9382 — order matters (see above)
    results.push(
      outcome.ok
        ? { index, status: 'success', ...created(outcome) }
        : {
            index,
            status: 'error',
            error: outcome.error,
            code: outcome.error.toLowerCase(),
            message: outcome.message,
            ...(outcome.current_version === undefined ? {} : { current_version: outcome.current_version }),
          },
    );
  }
  const succeeded = results.filter((r) => r.status === 'success').length;
  const answer = { results, summary: { total: results.length, succeeded, failed: results.length - succeeded } };
  await store(200, answer);
  return reply.code(200).send(answer);
}

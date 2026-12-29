import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, {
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
  planConsentRecord,
  type ConsentRecorded,
  type ConsentRefusal,
  type ConsentWriteContext,
  type ItemChange,
} from '@/services/consent/create_consent_record';
import { serialiseRows } from '@/services/consent/latest_consent';
import { saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { publishItemEvent } from '@/utils/publish_item_event';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler } from '../accounts/_account_access';
import { ledgerActor } from '@/services/consent/request_ledger';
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
    config: {
      rbac: { owner: true, capability: 'profiles.onboard' },
      subject_scope_allowed: true,
      scoped_precheck: childPrecheck,
    },
    schema: {
      operationId: 'createConsentRecords',
      tags: ['consent'],
      summary: 'Record consent, or a batch of consents',
      description:
        'An object body records one consent (`201`, or a problem). An array of up to 100 answers `200` with a result per entry. ' +
        'A version other than the current one is refused with `409 consent_version_stale` and `current_version`. ' +
        'A withdrawal (`decision: withdrawn`) is a new record; withdrawing profile consent pauses the profile. ' +
        'The same consent already current answers `200` with the held record and writes none.',
      security: [{ apiKeyAuth: [] }, { sessionAuth: [] }],
      headers: IdempotencyHeaders,
      body: CreateConsentRecordsBody,
      response: {
        200: z.union([CreatedConsentRecordsBatch, CreatedConsentRecord]),
        201: CreatedConsentRecord,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ConsentProblemResponse,
        409: ConsentProblemResponse,
        422: ConsentProblemResponse.describe(
          'A rule failed. `consent_required`: an organisation records account consent after the holder withdrew it; only the holder can give it again.',
        ),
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

/**
 * A child session's single entry is checked in full before the guardian code
 * is sent (stale version, prerequisite, configuration), so a refusal costs no
 * code. A batch is checked entry by entry after the code.
 */
async function childPrecheck(request: FastifyRequest): Promise<ConsentRefusal | null> {
  const caller = resolveCaller(request);
  const parsed = CreateConsentRecordBody.safeParse(request.body);
  if (caller.kind !== 'owner' || !parsed.success) return null;
  const plan = await planConsentRecord(parsed.data, {
    caller,
    actor: ledgerActor(request),
    guardianApproved: true,
    idempotencyKey: null,
    log: request.log,
  });
  return plan.ok ? null : plan;
}

/** One entry: validate and record, in the request's transaction. */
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
  try {
    return await createConsentRecord(parsed.data, ctx);
  } catch (err) {
    ctx.log.error({ err }, 'recording consent failed');
    return { ok: false, status: 500, error: 'CONSENT_WRITE_FAILED', message: 'Consent could not be recorded.' };
  }
}

/** After commit: the search index and the item caches follow the new lifecycle. */
async function publishChanges(changes: ItemChange[], log: FastifyBaseLogger): Promise<void> {
  await Promise.all(
    changes.map(async (changed) => {
      await publishItemEvent({ ...changed, op: 'upsert' }, log);
      await invalidateItemFetchCache(changed.item_network, changed.item_domain).catch((err: unknown) =>
        log.warn({ err }, 'cache invalidation after a consent change failed'),
      );
    }),
  );
}

const created = async (outcome: ConsentRecorded): Promise<CreatedConsentRecord> => {
  const [record] = await serialiseRows([outcome.row], null);
  if (!record) throw new Error('consent record did not serialise');
  return { ...record, ...(outcome.message === undefined ? {} : { message: outcome.message }) };
};

type Answered =
  | { kind: 'refused'; refusal: ConsentRefusal }
  | { kind: 'one'; status: 200 | 201; body: CreatedConsentRecord; changes: ItemChange[] }
  | { kind: 'batch'; body: CreatedConsentRecordsBatch; changes: ItemChange[] };

async function createHandler(request: CreateRequest, reply: FastifyReply, scope: IdempotencyScope | null) {
  const caller = resolveCaller(request);
  if (caller.kind === 'none') {
    return sendProblem(request, reply, 400, 'MISSING_ACTING_ORG', 'x-acting-org-id is required for a service caller.');
  }
  const base: ConsentWriteContext = {
    caller,
    actor: ledgerActor(request),
    guardianApproved: request.guardian_approved === true,
    idempotencyKey: scope?.key ?? null,
    log: request.log,
  };

  // One transaction for the rows and the stored answer: a lost race on the
  // Idempotency-Key rolls this request's rows back and replays the winner's
  // answer, so a retry never adds a second row.
  const body = request.body;
  const answered = await db.transaction(async (tx): Promise<Answered> => {
    const ctx = { ...base, exec: tx };
    if (!Array.isArray(body)) {
      const outcome = await recordOne(body, ctx);
      if (!outcome.ok) return { kind: 'refused', refusal: outcome };
      const status = outcome.existing === true ? 200 : 201;
      const answer = await created(outcome);
      await saveResponse(tx, scope, status, answer);
      return { kind: 'one', status, body: answer, changes: outcome.changed ? [outcome.changed] : [] };
    }
    // Sequential: entries such as terms then profile consent depend on the ones before.
    const results: CreatedConsentRecordsBatch['results'] = [];
    const changes: ItemChange[] = [];
    for (const [index, entry] of body.entries()) {
      const outcome = await recordOne(entry, ctx); // NOSONAR typescript:S9382 — order matters (see above)
      if (outcome.ok && outcome.changed) changes.push(outcome.changed);
      results.push(
        outcome.ok
          ? { index, status: 'success', ...(await created(outcome)) } // NOSONAR typescript:S9382 — order matters (see above)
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
    await saveResponse(tx, scope, 200, answer);
    return { kind: 'batch', body: answer, changes };
  });

  if (answered.kind === 'refused') return sendConsentProblem(request, reply, answered.refusal);
  await publishChanges(answered.changes, request.log);
  if (answered.kind === 'batch') return reply.code(200).send(answered.body);
  if (answered.status === 200) return reply.code(200).send(answered.body);
  return reply
    .code(201)
    .header('location', `/api/v1/consent-records/${answered.body.consent_record_id}`)
    .send(answered.body);
}

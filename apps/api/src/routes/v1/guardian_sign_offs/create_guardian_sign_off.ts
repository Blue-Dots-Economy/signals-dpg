import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  ConsentProblemResponse,
  CreateGuardianSignOffBody,
  GuardianSignOff,
  PreconditionRequiredResponse,
  ProblemOrLegacyResponse,
} from '@dpg/schemas';
import { assertCustody, resolveCaller, type Caller } from '@/services/authz/caller';
import type { ProfileCustody } from '@/services/authz/profile_reach';
import { guardianCodeApproves } from '@/services/authz/scoped_write_gate';
import { planSignOff, writeSignOff, type SignOffPlan } from '@/services/consent/guardian_sign_off';
import type { ConsentRefusal } from '@/services/consent/create_consent_record';
import { serialiseRows } from '@/services/consent/latest_consent';
import { isIdempotencyConflict, saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { publishItemEvent } from '@/utils/publish_item_event';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { sendProblem } from '@/utils/problem';
import { accountsErrorHandler } from '../accounts/_account_access';
import { sendConsentProblem } from '../consent_records/_consent_problem';

type SignOffRequest = FastifyRequest<{ Body: CreateGuardianSignOffBody }>;

const refuse = (request: FastifyRequest, reply: FastifyReply) => (status: number, error: string, message: string) =>
  sendProblem(request, reply, status, error, message);

/**
 * POST /api/v1/guardian-sign-offs (G1, signals-dpg#1061): the guardian signs
 * off a minor's profile. The first call answers `428 guardian_otp_required`
 * and sends a code to the guardian account's verified contact; the same body
 * repeated with `X-Guardian-OTP` records the rows. In a child's own session the
 * session's guardian gate asks for that code instead.
 */
export const create_guardian_sign_off: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    method: 'POST',
    url: '',
    config: { rbac: { access: 'signed_in' }, subject_scope_allowed: true, scoped_precheck: childPrecheck },
    schema: {
      operationId: 'createGuardianSignOff',
      tags: ['consent'],
      summary: "Sign off a minor's profile as their guardian",
      description:
        'Signed-in guardian only. Without `X-Guardian-OTP` the answer is `428 guardian_otp_required` and a code goes to the ' +
        'guardian account\'s verified contact; repeat the same body with the code to record the declaration, the documents ' +
        'and each statement, all given by the guardian. A version other than the current one is `409 consent_version_stale`.',
      security: [{ sessionAuth: [] }],
      headers: IdempotencyHeaders,
      body: CreateGuardianSignOffBody,
      response: {
        201: GuardianSignOff,
        400: ProblemOrLegacyResponse,
        403: ProblemOrLegacyResponse,
        404: ConsentProblemResponse,
        409: ConsentProblemResponse,
        422: ConsentProblemResponse,
        428: PreconditionRequiredResponse,
        429: ProblemOrLegacyResponse,
        500: ProblemOrLegacyResponse,
        503: ProblemOrLegacyResponse,
      },
    },
    errorHandler: accountsErrorHandler,
    handler: withIdempotencyKey<SignOffRequest>('guardian_sign_offs.create', signOffHandler, { refusal: refuse }),
  });
};

/** The owner's reach: their own profiles; a child session only the child's. */
const reachOf = (caller: Caller, request: FastifyRequest) => (item: ProfileCustody & { created_by: string; item_id: string }) =>
  assertCustody(caller, item, request.log);

/** A child session's sign-off is checked in full before the guardian code is sent. */
async function childPrecheck(request: FastifyRequest): Promise<ConsentRefusal | null> {
  const caller = resolveCaller(request);
  const parsed = CreateGuardianSignOffBody.safeParse(request.body);
  if (caller.kind !== 'owner' || !parsed.success) return null;
  const plan = await planSignOff(parsed.data, caller.account_id, reachOf(caller, request));
  return plan.ok ? null : plan;
}

async function signOffHandler(request: SignOffRequest, reply: FastifyReply, scope: IdempotencyScope | null) {
  const caller = resolveCaller(request);
  if (caller.kind !== 'owner') {
    return sendConsentProblem(request, reply, {
      ok: false,
      status: 422,
      error: 'U18_NOT_ALLOWED',
      message: "A minor's profile is signed off by their guardian, signed in, not by an organisation.",
    });
  }
  const plan: SignOffPlan | ConsentRefusal = await planSignOff(request.body, caller.account_id, reachOf(caller, request));
  if (!plan.ok) return sendConsentProblem(request, reply, plan);

  // A child session has already passed its guardian gate; the guardian signed in
  // as themselves confirms with the code here, so there is one code either way.
  if (request.guardian_approved !== true && !(await guardianCodeApproves(request, reply))) return reply;

  // The rows and the stored answer commit together: a lost race on the
  // Idempotency-Key rolls this request's rows back and replays the winner's.
  let answer: GuardianSignOff | undefined;
  let written: Awaited<ReturnType<typeof writeSignOff>>;
  try {
    written = await writeSignOff(request.body, plan, {
      idempotencyKey: scope?.key ?? null,
      log: request.log,
      inTransaction: async (tx, signed) => {
        answer = {
          item_id: request.body.item_id,
          records: await serialiseRows(signed.rows, null),
          ...(signed.message === undefined ? {} : { message: signed.message }),
        };
        await saveResponse(tx, scope, 201, answer);
      },
    });
  } catch (err) {
    if (isIdempotencyConflict(err)) throw err;
    request.log.error({ err }, 'recording the guardian sign-off failed');
    return sendProblem(request, reply, 500, 'CONSENT_WRITE_FAILED', 'The sign-off could not be recorded.');
  }
  if (written.changed) {
    const changed = written.changed;
    await Promise.all([
      publishItemEvent({ ...changed, op: 'upsert' }, request.log),
      invalidateItemFetchCache(changed.item_network, changed.item_domain).catch((err: unknown) =>
        request.log.warn({ err }, 'cache invalidation after a guardian sign-off failed'),
      ),
    ]);
  }
  return reply.code(201).send(answer);
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import z, { PROBLEM_TYPE_BASE, type ProblemError } from '@dpg/schemas';
import { STATUS_CODES } from 'node:http';
import type { BulkItemResult } from '@/utils/bulk_runner';

/** Status and code of a per-action failure on the `/actions` routes. */
type StandardFailure = { status: number; error: string };

/**
 * Today's per-action codes, as the `/actions` routes name them. The services
 * keep today's codes so `/action/*` answers exactly as before; these routes
 * rename the few that the standard names differently and give each a status.
 */
const RENAMED: Record<string, StandardFailure> = {
  // The source profile is not the caller's (or not in its custody): its
  // existence is not disclosed (G4).
  SOURCE_ITEM_NOT_FOUND: { status: 404, error: 'ITEM_NOT_FOUND' },
  SOURCE_ITEM_NOT_OWNED_BY_ACTOR: { status: 404, error: 'ITEM_NOT_FOUND' },
  TARGET_ITEM_NOT_FOUND: { status: 404, error: 'ITEM_NOT_FOUND' },
  ACTION_LIMIT_REACHED: { status: 422, error: 'PAIR_CAP_REACHED' },
  INVALID_ACTION_REQUEST: { status: 422, error: 'REQUIREMENTS_INVALID' },
  // A party of the action asking for a change that is not theirs to make, or
  // one the action's state no longer allows.
  NOT_SOURCE_ITEM_OWNER: { status: 409, error: 'INVALID_STATUS_TRANSITION' },
  NOT_TARGET_ITEM_OWNER: { status: 409, error: 'INVALID_STATUS_TRANSITION' },
  ACTION_CANCELLED: { status: 409, error: 'INVALID_STATUS_TRANSITION' },
  RECEIVER_ALREADY_ACTED: { status: 409, error: 'INVALID_STATUS_TRANSITION' },
};

const STATUS: Record<string, number> = {
  ITEM_NOT_FOUND: 404,
  ACTION_NOT_FOUND: 404,
  INVALID_PAYLOAD: 400,
  UNSERVED_DOMAIN_BINDING: 400,
  MISSING_ACTING_ORG: 400,
  PROFILE_NOT_LIVE: 409,
  INVALID_STATUS_TRANSITION: 409,
  ACTION_CONFLICT: 409,
  GUARDIAN_OTP_THROTTLED: 429,
  GUARDIAN_OTP_RATE_LIMITED: 429,
  PARTITION_SETUP_FAILED: 500,
  CONSENT_WRITE_FAILED: 500,
  CONSENT_VERSION_UNCONFIGURED: 500,
  INTERNAL_SERVER_ERROR: 500,
  TARGET_INSTANCE_UNAVAILABLE: 502,
  PERMISSIONS_UNAVAILABLE: 503,
  OTP_PROVIDER_UNAVAILABLE: 503,
  NO_OTP_PROVIDER: 503,
  // Refusals of the action itself, by this instance or the target instance.
  CONSENT_REQUIRED: 422,
  GUARDIAN_OTP_REQUIRED: 422,
  GUARDIAN_OTP_INVALID: 422,
  GUARDIAN_MUST_BE_ADULT: 422,
  MINOR_ACTION_CHANNEL_BLOCKED: 422,
  MINOR_BULK_ACTION_BLOCKED: 422,
  SELF_ACTION_NOT_ALLOWED: 422,
  INVALID_TARGET_ITEM: 422,
  INVALID_TARGET_INSTANCE: 422,
  INVALID_ACTION_EVENT: 422,
  ACTION_STATUS_UNKNOWN: 422,
  PAIR_CAP_REACHED: 422,
  REQUIREMENTS_INVALID: 422,
};

/**
 * A code not listed here came back from the relay or the target instance
 * (a peer-auth refusal, `TARGET_INSTANCE_ERROR`, …): a fault between
 * instances, not of the caller's request, so it is a 502.
 */
export function standardFailure(error: string): StandardFailure {
  return RENAMED[error] ?? { status: STATUS[error] ?? 502, error };
}

const ErrorExtras = z.object({
  message: z.string(),
  fields: z.record(z.string(), z.string()).optional(),
  sent_to: z.string().optional(),
});

/** One failed action of a batch, with its standard `error` and `code`. */
function standardResult<T>(result: BulkItemResult<T>): BulkItemResult<T> & { code?: string } {
  if (result.status !== 'error') return result;
  const { error } = standardFailure(result.error);
  return { ...result, error, code: error.toLowerCase() };
}

export const standardResults = <T>(results: BulkItemResult<T>[] | undefined) =>
  (results ?? []).map((r) => standardResult(r));

/** Sends one failed action as problem details (RFC 9457) with its standard code. */
export function sendActionProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  failure: { error: string; message: string; fields?: Record<string, string>; sent_to?: string },
): FastifyReply {
  const { status, error } = standardFailure(failure.error);
  const code = error.toLowerCase();
  const errors: ProblemError[] = Object.entries(failure.fields ?? {}).map(([field, detail]) => ({
    code: 'invalid',
    pointer: `/requirements_snapshot/${field.replaceAll('.', '/')}`,
    detail,
  }));
  return reply
    .code(status)
    .type('application/problem+json')
    .send({
      type: `${PROBLEM_TYPE_BASE}${code}`,
      title: STATUS_CODES[status] ?? 'Error',
      status,
      detail: failure.message,
      code,
      request_id: request.id,
      error,
      message: failure.message,
      ...(errors.length > 0 ? { errors } : {}),
      ...(failure.sent_to === undefined ? {} : { sent_to: failure.sent_to }),
    });
}

/** The single failed result of a one-action run, read back as a problem. */
export function failureOf(result: BulkItemResult<unknown> | undefined) {
  if (result?.status !== 'error') return undefined;
  const extras = ErrorExtras.safeParse(result);
  return {
    error: result.error,
    message: result.message,
    ...(extras.success ? { fields: extras.data.fields, sent_to: extras.data.sent_to } : {}),
  };
}

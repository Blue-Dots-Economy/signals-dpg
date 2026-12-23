import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { FastifyReply, FastifyRequest } from 'fastify';
import z, { PROBLEM_TYPE_BASE } from '@dpg/schemas';
import { SESSION_COOKIE } from '@api/plugins/auth/resolve_browser_session';
import {
  assertVerifyAttemptAllowed,
  GuardianOtpError,
  guardianOtpErrorReply,
  issueGuardianOtp,
  verifyGuardianOtp,
} from '@/services/guardian_otp';
import { getOwnerOtpContact } from '@/services/owner_contact';
import { sendProblem } from '@/utils/problem';
import { checkScopedTarget } from './scoped_target';
import { scopedWriteMessage } from './scoped_write_action';

export const GUARDIAN_OTP_HEADER = 'x-guardian-otp';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const RevealQuery = z.looseObject({ reveal: z.union([z.string(), z.array(z.string())]).optional() });

/** Every unsafe method needs the guardian; a read does only when it asks to reveal private fields. */
function isGated(request: FastifyRequest): boolean {
  if (!SAFE_METHODS.has(request.method)) return true;
  const query = RevealQuery.safeParse(request.query);
  return query.success && [query.data.reveal ?? []].flat().length > 0;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * JSON with object keys sorted at every level, so one logical body has one
 * digest. A value a schema transformed into a Date, Map, Set or other object
 * with `toJSON` is written by its contents: as an empty object, two different requests would share a code.
 * Limits, unreachable from today's JSON bodies: a Map hashes like a plain
 * `{ map: [...] }` object at the same position, and a BigInt throws.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(Number.isNaN(value.getTime()) ? null : value.toISOString());
  if (value instanceof Map) return canonicalJson({ map: [...value.entries()] });
  if (value instanceof Set) return canonicalJson({ set: [...value.values()] });
  if (value !== null && typeof value === 'object' && 'toJSON' in value && typeof value.toJSON === 'function') {
    return canonicalJson(value.toJSON());
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
    const members = entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v));
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * A child session's writes need the guardian (R-O12). The first request gets
 * 428 `GUARDIAN_OTP_REQUIRED` and a code sent to the guardian account's own
 * verified contact; the repeat carries it in `x-guardian-otp`. A code is bound
 * to the session, the method, the route and every path parameter, query
 * parameter and body field, so it approves exactly the request the guardian
 * was asked about, and is used once. A target the child does not hold is
 * refused as the route would refuse it, before any code is sent. On success
 * `request.guardian_approved` is set, which the action gate takes as the
 * guardian's answer, so no second code is asked for.
 *
 * Attached to every route marked `subject_scope_allowed` (`route_access.ts`),
 * after auth. Routes that only pick or report the session's identity
 * (`identity_choice_allowed`) are not gated.
 */
export async function scoped_write_gate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!request.subject_scope) return;
  if (request.routeOptions?.config?.identity_choice_allowed === true) return;
  if (!isGated(request)) return;
  const routeCheck = request.routeOptions?.config?.scoped_precheck;
  const precheck = async (req: FastifyRequest) => (await checkScopedTarget(req)) ?? (routeCheck ? await routeCheck(req) : null);
  if (await guardianCodeApproves(request, reply, { precheck })) request.guardian_approved = true;
}

/**
 * The guardian code itself: without `x-guardian-otp`, sends a code to the
 * signed-in account's verified contact and answers 428; with it, checks the
 * code. The code is bound to the session, the account, the method, the route
 * and the canonical digest of the params, query and body, and is used once.
 * True when the code approves this request; otherwise the reply is sent.
 * `precheck` may refuse the request before a code is sent.
 */
export async function guardianCodeApproves(
  request: FastifyRequest,
  reply: FastifyReply,
  opts: { precheck?: (request: FastifyRequest) => Promise<GateRefusal | null> } = {},
): Promise<boolean> {
  const route = request.routeOptions?.url ?? request.url;
  const session = sha256(request.cookies?.[SESSION_COOKIE] ?? '');
  const content = sha256(canonicalJson({ params: request.params, query: request.query, body: request.body }));
  const scope = `sw:${session}:${request.user.id}:${request.method}:${route}:${content}`;

  const header = request.headers[GUARDIAN_OTP_HEADER];
  const otp = typeof header === 'string' && header.trim() !== '' ? header.trim() : null;
  try {
    // Before a code is sent, and again before one is used: a refusal costs no code.
    const refusal = opts.precheck ? await opts.precheck(request) : null;
    if (refusal) {
      await sendRefusal(request, reply, refusal);
      return false;
    }
    if (otp === null) {
      await challenge(request, reply, scope);
      return false;
    }
    await assertVerifyAttemptAllowed(scope);
    if (!(await verifyGuardianOtp({ scope, otp }))) {
      await sendProblem(request, reply, 403, 'GUARDIAN_OTP_INVALID', 'The code is wrong, expired or already used.');
      return false;
    }
  } catch (err) {
    const mapped = err instanceof GuardianOtpError ? guardianOtpErrorReply(err) : null;
    if (!mapped) throw err;
    await sendProblem(request, reply, mapped.status, mapped.error, mapped.message);
    return false;
  }
  return true;
}

/** A refusal answered before the code; `current_version` rides along on a stale consent version. */
export interface GateRefusal {
  status: number;
  error: string;
  message: string;
  current_version?: number;
}

async function sendRefusal(request: FastifyRequest, reply: FastifyReply, refusal: GateRefusal): Promise<void> {
  if (refusal.current_version === undefined) {
    await sendProblem(request, reply, refusal.status, refusal.error, refusal.message);
    return;
  }
  const code = refusal.error.toLowerCase();
  await reply
    .code(refusal.status)
    .type('application/problem+json')
    .send({
      type: `${PROBLEM_TYPE_BASE}${code}`,
      title: STATUS_CODES[refusal.status] ?? 'Error',
      status: refusal.status,
      detail: refusal.message,
      code,
      request_id: request.id,
      error: refusal.error,
      message: refusal.message,
      current_version: refusal.current_version,
    });
}

async function challenge(request: FastifyRequest, reply: FastifyReply, scope: string): Promise<void> {
  const contact = await getOwnerOtpContact(request.user.id);
  if (!contact) {
    await sendProblem(
      request,
      reply,
      503,
      'GUARDIAN_CONTACT_UNAVAILABLE',
      'The parent or guardian account has no verified phone or email to approve this.',
    );
    return;
  }
  const { scenario, variables } = await scopedWriteMessage(request, request.user.id, contact.name);
  const { sentTo } = await issueGuardianOtp({
    scope,
    contact: contact.contact,
    contactType: contact.contactType,
    scenario,
    variables,
    log: request.log,
  });
  const code = 'guardian_otp_required';
  const message = 'A parent or guardian must approve this. Send the code they received in x-guardian-otp.';
  await reply
    .code(428)
    .type('application/problem+json')
    .send({
      type: `${PROBLEM_TYPE_BASE}${code}`,
      title: 'Precondition Required',
      status: 428,
      detail: message,
      code,
      request_id: request.id,
      error: 'GUARDIAN_OTP_REQUIRED',
      message,
      sent_to: sentTo,
    });
}

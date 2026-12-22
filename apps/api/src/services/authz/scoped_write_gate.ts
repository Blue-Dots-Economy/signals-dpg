import { createHash } from 'node:crypto';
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
import { scopedWriteMessage } from './scoped_write_action';

export const GUARDIAN_OTP_HEADER = 'x-guardian-otp';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const RevealQuery = z.looseObject({
  reveal: z.union([z.string(), z.array(z.string())]).optional(),
  item_id: z.union([z.string(), z.array(z.string())]).optional(),
  account_id: z.string().optional(),
});
const TargetParams = z.looseObject({ item_id: z.string().optional(), account_id: z.string().optional() });

const asList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : [v].flat());

/**
 * What the request does that needs the guardian, or null. Every unsafe method
 * does; a read does only when it asks to reveal private fields.
 */
function gatedTarget(request: FastifyRequest): string | null {
  const params = TargetParams.safeParse(request.params);
  const target = params.success ? (params.data.item_id ?? params.data.account_id ?? '') : '';
  if (!SAFE_METHODS.has(request.method)) return target;
  const query = RevealQuery.safeParse(request.query);
  if (!query.success || asList(query.data.reveal).length === 0) return null;
  if (target !== '') return target;
  // A list reveal names its records in the query; the code is bound to them.
  const ids = [...asList(query.data.item_id)].sort((a, b) => (a < b ? -1 : Number(a > b)));
  return `${ids.join(',')}|${query.data.account_id ?? ''}`;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** JSON with object keys sorted at every level, so one logical body has one digest. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * A child session's writes need the guardian (R-O12). The first request gets
 * 428 `GUARDIAN_OTP_REQUIRED` and a code sent to the guardian account's own
 * verified contact; the repeat carries it in `x-guardian-otp`. A code is bound
 * to the session, method, route, target and (for a write) the body, so it
 * approves exactly the request the guardian was asked about, and is used once. On success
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
  const target = gatedTarget(request);
  if (target === null) return;

  const route = request.routeOptions?.url ?? request.url;
  const session = sha256(request.cookies?.[SESSION_COOKIE] ?? '');
  const body = SAFE_METHODS.has(request.method) ? '-' : sha256(canonicalJson(request.body));
  const scope = `sw:${session}:${request.method}:${route}:${target === '' ? '-' : sha256(target)}:${body}`;

  const header = request.headers[GUARDIAN_OTP_HEADER];
  const otp = typeof header === 'string' && header.trim() !== '' ? header.trim() : null;
  try {
    if (otp === null) {
      await challenge(request, reply, scope);
      return;
    }
    await assertVerifyAttemptAllowed(scope);
    if (!(await verifyGuardianOtp({ scope, otp }))) {
      await sendProblem(request, reply, 403, 'GUARDIAN_OTP_INVALID', 'The code is wrong, expired or already used.');
      return;
    }
  } catch (err) {
    const mapped = err instanceof GuardianOtpError ? guardianOtpErrorReply(err) : null;
    if (!mapped) throw err;
    await sendProblem(request, reply, mapped.status, mapped.error, mapped.message);
    return;
  }
  request.guardian_approved = true;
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

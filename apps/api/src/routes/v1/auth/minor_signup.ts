import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import z, { ProblemOrLegacyResponse, ProblemResponse } from '@dpg/schemas';
import { instance } from '@/config';
import { public_rate_limit } from '@/middleware/public_rate_limit';
import { MobilePhoneField } from '@/services/phone';
import {
  confirmGuardian,
  MINOR_SIGNUP_TTL_SEC,
  startMinorSignup,
  type MinorSignupCode,
} from '@/services/auth/minor_signup';
import { sendProblem } from '@/utils/problem';

/** Carries the sign-up id between the steps and into the login callback. */
export const MINOR_SIGNUP_COOKIE = 'minor_signup';
const MINOR_SIGNUP_COOKIE_PATH = '/api/v1/auth';

function minorSignupCookieOptions() {
  return {
    httpOnly: true,
    secure: instance.INSTANCE_ENV !== 'development',
    sameSite: 'lax' as const,
    path: MINOR_SIGNUP_COOKIE_PATH,
    maxAge: MINOR_SIGNUP_TTL_SEC,
  };
}

export function clearMinorSignupCookie(reply: FastifyReply): void {
  reply.clearCookie(MINOR_SIGNUP_COOKIE, { path: MINOR_SIGNUP_COOKIE_PATH });
}

const Contact = z.union([
  z.object({ phone: MobilePhoneField }).strict(),
  z.object({ email: z.email() }).strict(),
]);

const StartBody = z.object({
  /** The child's own phone or email, or the guardian's when they share one. */
  minor: Contact,
  minor_name: z.string().trim().min(1).max(200),
  minor_birth_year: z.number().int().min(1900).max(new Date().getUTCFullYear()),
  guardian: Contact,
  network: z.string().min(1),
  domain: z.string().min(1),
});

const StartResponse = z.object({
  /** The child and the guardian use the same phone or email. */
  shared: z.boolean(),
  /** Where the guardian's code went, masked. Sent on a shared contact too. */
  guardian_sent_to: z.string(),
});

const GuardianBody = z.object({
  /** The guardian's code, needed until it has been accepted once for this sign-up. */
  otp: z.string().regex(/^\d{6}$/).optional(),
  /** The guardian confirms they are 18 or over. Needed when their account has no known adult age. */
  adult_confirmed: z.boolean().optional(),
});

const GuardianResponse = z.object({
  next: z.literal('login'),
  /** The phone or email to sign in with next: the child's, or the shared one. */
  login_hint: z.string(),
});

const STATUS: Record<MinorSignupCode, 400 | 403 | 404 | 409 | 422 | 429 | 500 | 503> = {
  MINOR_SESSIONS_DISABLED: 403,
  SIGNUP_NOT_AVAILABLE: 403,
  SELF_SIGNUP_DISABLED: 403,
  LOGIN_CHANNEL_DISABLED: 403,
  SIGNUP_RATE_LIMITED: 429,
  NO_IDENTIFIER: 400,
  DOMAIN_NOT_SERVED: 400,
  NOT_A_MINOR: 422,
  CONTACT_HAS_ACCOUNT: 409,
  CHILD_ALREADY_LINKED: 409,
  MINOR_SIGNUP_NOT_FOUND: 404,
  OTP_REQUIRED: 400,
  INVALID_OTP: 400,
  OTP_VERIFY_THROTTLED: 429,
  OTP_RATE_LIMITED: 429,
  OTP_PROVIDER_UNAVAILABLE: 503,
  USER_BANNED: 403,
  GUARDIAN_MUST_BE_ADULT: 403,
  GUARDIAN_ADULT_CONFIRMATION_REQUIRED: 422,
  WARD_LIMIT_REACHED: 409,
  CHILD_NAME_TAKEN: 409,
  MINOR_SIGNUP_IN_PROGRESS: 409,
  SIGNUP_FAILED: 500,
};

const problems = {
  // Also Fastify's own body-validation answer, which is not a problem document.
  400: ProblemOrLegacyResponse,
  403: ProblemResponse,
  404: ProblemResponse,
  409: ProblemResponse,
  422: ProblemResponse,
  429: ProblemResponse,
  500: ProblemResponse,
  503: ProblemResponse,
};

/**
 * Minor-led sign-up (public: the child has no account). Gated like
 * `/auth/signup` by SELF_SIGNUP_MODE and LOGIN_CHANNELS for both contacts, and
 * by MINOR_SESSIONS_ENABLED. The login callback finishes it
 * (`completeMinorSignup`).
 */
export const auth_minor_signup: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/minor-signup',
    method: 'POST',
    config: { rbac: { access: 'public' } },
    preHandler: public_rate_limit('auth_minor_signup', 20),
    schema: {
      operationId: 'startMinorSignup',
      tags: ['auth'],
      summary: "Start a child's sign-up",
      security: [],
      body: StartBody,
      response: { 200: StartResponse, ...problems },
    },
    handler: async (request, reply) => {
      const result = await startMinorSignup({ ...request.body, clientIp: request.ip }, request.log);
      if (!result.ok) return sendProblem(request, reply, STATUS[result.code], result.code, result.message);
      reply.setCookie(MINOR_SIGNUP_COOKIE, result.signupId, minorSignupCookieOptions());
      return reply.code(200).send({
        shared: result.shared,
        guardian_sent_to: result.guardianSentTo,
      });
    },
  });

  fastify.route({
    url: '/minor-signup/guardian',
    method: 'POST',
    config: { rbac: { access: 'public' } },
    preHandler: public_rate_limit('auth_minor_signup_guardian', 20),
    schema: {
      operationId: 'confirmMinorSignupGuardian',
      tags: ['auth'],
      summary: "Confirm the guardian for a child's sign-up",
      security: [],
      body: GuardianBody,
      response: { 200: GuardianResponse, ...problems },
    },
    handler: async (request, reply) => {
      const result = await confirmGuardian(request.cookies?.[MINOR_SIGNUP_COOKIE], request.body, request.log);
      if (!result.ok) return sendProblem(request, reply, STATUS[result.code], result.code, result.message);
      return reply.code(200).send({ next: result.next, login_hint: result.loginHint });
    },
  });
};

import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  SignupGuardianBodySchema,
  SignupGuardianResponseSchema,
  type SignupGuardianBody,
  SignupGuardianVerifyBodySchema,
  SignupGuardianVerifyResponseSchema,
  type SignupGuardianVerifyBody,
} from '@dpg/schemas';
import { apiConfig } from '@/config';
import { redis } from '@api/db/secondary/redis';
import {
  startSignupGuardian,
  verifySignupGuardian,
  SignupGuardianError,
  type SignupIdentifier,
} from '@/services/signup_guardian';
import { GuardianOtpError } from '@/services/guardian_otp';
import { cleanMobilePhone } from '@/services/phone';

// Per-IP fixed window on this PUBLIC, unauthenticated send route (mirrors
// u18_precheck) — a first line against OTP-send abuse before the per-scope /
// per-guardian-contact caps in issueGuardianOtp.
const SIGNUP_GUARDIAN_RL_WINDOW_SEC = 300;
const SIGNUP_GUARDIAN_RL_MAX = 10;

// Increment the per-IP counter; return true when the caller is OVER the window.
// Fail-open on a limiter error (the per-contact cap still applies downstream).
async function overIpLimit(ip: string): Promise<boolean> {
  try {
    const key = `u18_signup_guardian_rl:${ip}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, SIGNUP_GUARDIAN_RL_WINDOW_SEC);
    return n > SIGNUP_GUARDIAN_RL_MAX;
  } catch {
    return false;
  }
}

type StartReq = FastifyRequest<{ Body: SignupGuardianBody }>;
type VerifyReq = FastifyRequest<{ Body: SignupGuardianVerifyBody }>;

/** The ward's identifier; a phone is cleaned to E.164, the form sign-up stores it in. */
function identifierFrom(body: {
  email?: string;
  phoneNumber?: string;
}): { ok: true; value: SignupIdentifier } | { ok: false; message: string } {
  // Schema-enforced: exactly one of email/phoneNumber is present.
  if (body.email) return { ok: true, value: { email: body.email } };
  const phone = cleanMobilePhone(body.phoneNumber);
  if (!phone.ok) return phone;
  return { ok: true, value: { phoneNumber: phone.value as string } };
}

const SIGNUP_GUARDIAN_ERROR_STATUS: Record<SignupGuardianError['code'], number> = {
  UNKNOWN_NETWORK: 400,
  NOT_GATED: 400,
  NOT_A_MINOR: 409,
  SAME_CONTACT_NOT_ALLOWED: 409,
  GUARDIAN_WARD_LIMIT: 409,
  INVALID_OTP: 400,
  NO_PENDING_SIGNUP: 400,
};

function guardianOtpErrorStatus(code: GuardianOtpError['code']): number {
  if (code === 'RATE_LIMITED') return 429;
  if (code === 'NO_OTP_PROVIDER') return 503;
  return 429; // VERIFY_THROTTLED
}

/**
 * Pre-auth, signup-scoped guardian consent.
 *
 * Both routes are public and unauthenticated (no `auth_middleware_if_enabled`):
 * the account does not exist yet, so the flow is keyed on the signup
 * identifier itself (see `services/signup_guardian.ts`).
 */
export const u18_signup_guardian: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/u18/signup/guardian',
    config: { rbac: { access: 'public' } },
    method: 'POST',
    schema: {
      tags: ['consent'],
      body: SignupGuardianBodySchema,
      response: { 200: SignupGuardianResponseSchema },
    },
    handler: start_handler,
  });

  fastify.route({
    url: '/u18/signup/guardian/verify',
    config: { rbac: { access: 'public' } },
    method: 'POST',
    schema: {
      tags: ['consent'],
      body: SignupGuardianVerifyBodySchema,
      response: { 200: SignupGuardianVerifyResponseSchema },
    },
    handler: verify_handler,
  });
};

const start_handler = async (request: StartReq, reply: FastifyReply) => {
  if (await overIpLimit(request.ip)) {
    return reply.code(429).send({ error: 'OTP_RATE_LIMITED', message: 'Too many requests; try again shortly' });
  }

  const body = request.body;
  if (!apiConfig.served_domains.some((b) => b.network === body.network && b.domain === body.domain)) {
    return reply.code(400).send({
      error: 'UNKNOWN_NETWORK',
      message: `Network/domain "${body.network}/${body.domain}" is not served`,
    });
  }
  const identifier = identifierFrom(body);
  if (!identifier.ok) {
    return reply.code(400).send({ error: 'INVALID_PHONE', message: identifier.message });
  }
  const phone = cleanMobilePhone(body.guardianPhone);
  if (!phone.ok) return reply.code(400).send({ error: 'INVALID_PHONE', message: phone.message });

  try {
    await startSignupGuardian({
      network: body.network,
      domain: body.domain,
      identifier: identifier.value,
      age: body.age,
      guardianName: body.guardianName,
      guardianEmail: body.guardianEmail,
      guardianPhone: phone.value,
      guardianDeclarationAccepted: body.guardianDeclarationAccepted,
      sameContactAcknowledged: body.sameContactAcknowledged,
      log: request.log,
    });
  } catch (err) {
    if (err instanceof SignupGuardianError) {
      return reply.code(SIGNUP_GUARDIAN_ERROR_STATUS[err.code]).send({ error: err.code, message: err.code });
    }
    if (err instanceof GuardianOtpError) {
      return reply.code(guardianOtpErrorStatus(err.code)).send({ error: err.code, message: err.code });
    }
    request.log.error({ err }, 'Failed to start signup guardian flow');
    return reply.code(500).send({ error: 'SIGNUP_GUARDIAN_FAILED', message: 'Failed to start guardian verification' });
  }

  return reply.code(200).send({ otpSent: true });
};

const verify_handler = async (request: VerifyReq, reply: FastifyReply) => {
  const body = request.body;
  if (body.network && !apiConfig.served_domains.some((b) => b.network === body.network)) {
    return reply.code(400).send({ error: 'UNKNOWN_NETWORK', message: `Network "${body.network}" is not served` });
  }

  const identifier = identifierFrom(body);
  if (!identifier.ok) {
    return reply.code(400).send({ error: 'INVALID_PHONE', message: identifier.message });
  }

  try {
    await verifySignupGuardian({ identifier: identifier.value, otp: body.otp });
  } catch (err) {
    if (err instanceof SignupGuardianError) {
      return reply.code(SIGNUP_GUARDIAN_ERROR_STATUS[err.code]).send({ error: err.code, message: err.code });
    }
    if (err instanceof GuardianOtpError) {
      return reply.code(guardianOtpErrorStatus(err.code)).send({ error: err.code, message: err.code });
    }
    request.log.error({ err }, 'Failed to verify signup guardian OTP');
    return reply.code(500).send({ error: 'SIGNUP_GUARDIAN_VERIFY_FAILED', message: 'Failed to verify guardian OTP' });
  }

  return reply.code(200).send({ verified: true });
};

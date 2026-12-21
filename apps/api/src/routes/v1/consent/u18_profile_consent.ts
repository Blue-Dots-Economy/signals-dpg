import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  U18ProfileConsentBodySchema, U18ProfileConsentResponseSchema, type U18ProfileConsentBody,
  U18ProfileConsentVerifyBodySchema, U18ProfileConsentVerifyResponseSchema, type U18ProfileConsentVerifyBody,
  U18ProfilePrecreateBodySchema, U18ProfilePrecreateResponseSchema, type U18ProfilePrecreateBody,
  U18ProfilePrecreateVerifyBodySchema, U18ProfilePrecreateVerifyResponseSchema, type U18ProfilePrecreateVerifyBody,
  U18ProfileFinalizeBodySchema, U18ProfileFinalizeResponseSchema, type U18ProfileFinalizeBody,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { redis } from '@api/db/secondary/redis';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { apiConfig } from '@/config';
import { guardianConsentRequired } from '@/services/minor';
import { getNetworkConfigById } from '@/network_configs';
import { isMinorBirthYear, isMinorProfile, readOwnedProfileSubject } from '@/services/minor_profile';
import { getOwnerOtpContact } from '@/services/owner_contact';
import { GUARDIAN_MUST_BE_ADULT, isEligibleGuardianAccount } from '@/services/guardian_eligibility';
import { resolveConsentVersion } from '@/services/consent_version';
import {
  issueGuardianOtp, verifyGuardianOtp, assertVerifyAttemptAllowed, guardianOtpErrorReply,
} from '@/services/guardian_otp';
import {
  recordGuardianProfileConsentAndPromote,
  type GuardianConsentVersions,
  liveLimitMessage,
  type PromotionResult,
} from '@/services/item_service';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { publishItemEvent } from '@/utils/publish_item_event';
import { requestActor } from '@/utils/audit_actor';

/**
 * After-commit side effects of a guardian promotion (`draft` → `live`), shared
 * by the verify and finalize handlers; `accept_profile_consent.ts` does the
 * same.
 *
 * Runs after the transaction, never inside it: an event published pre-commit
 * lets the search worker re-index the stale `draft`. Best-effort: the promotion
 * is committed, so a Redis or cache failure must not turn it into a 500; the
 * signals-search reconciliation sweep is the backstop.
 */
async function afterGuardianPromotion(
  body: { network: string; item_domain: string; item_type: string; item_id: string },
  log: FastifyRequest['log'],
): Promise<void> {
  // Both item read caches (1s local, domain-TTL inter-instance) hold a stale `draft`.
  await invalidateItemFetchCache(body.network, body.item_domain).catch((err) =>
    log.warn({ err }, 'cache invalidation after guardian profile-consent promotion failed'),
  );
  // signals-search reads are live-only, so an unpublished promotion keeps the
  // profile out of search.
  await publishItemEvent(
    {
      item_network: body.network,
      item_domain: body.item_domain,
      item_type: body.item_type,
      item_id: body.item_id,
      op: 'upsert',
    },
    log,
  ).catch((err) =>
    log.warn({ err }, 'item event publish after guardian profile-consent promotion failed'),
  );
}

const profileScope = (userId: string, itemId: string) => `${userId}:profile:${itemId}`;
// Pre-create OTP is scoped to the owner + network + domain (no item yet). The
// verify sets a short-lived token under this key; finalize consumes it.
const precreateScope = (userId: string, network: string, domain: string) =>
  `${userId}:profile_create:${network}:${domain}`;
const precreateTokenKey = (userId: string, network: string, domain: string) =>
  `u18:precreate:${userId}:${network}:${domain}`;
const PRECREATE_TOKEN_TTL_SEC = 900; // 15 min — long enough to fill + submit the form after verifying

/**
 * The caller owns the profile, its subject is a minor now (#1095), and the
 * caller is a known adult who may confirm for them (`isEligibleGuardian`).
 */
async function assertOwnedMinorItem(userId: string, body: { network: string; item_domain: string; item_type: string; item_id: string }) {
  const profile = await readOwnedProfileSubject(userId, {
    network: body.network, item_domain: body.item_domain, item_type: body.item_type, item_id: body.item_id,
  });
  if (!profile) return { ok: false as const, code: 'NOT_ITEM_OWNER', status: 403 };
  if (profile.subject_birth_year === null || !isMinorProfile(profile)) {
    return { ok: false as const, code: 'NOT_A_MINOR', status: 409 };
  }
  if (!(await isEligibleGuardianAccount(userId))) {
    return { ok: false as const, code: GUARDIAN_MUST_BE_ADULT.error, status: 409 };
  }
  return { ok: true as const, subjectBirthYear: profile.subject_birth_year };
}

/** Every U18 document the guardian accepts with the OTP; null when one is not configured. */
async function resolveGuardianVersions(network: string, brand: string | null | undefined): Promise<GuardianConsentVersions | null> {
  const [profile_creation, terms, privacy, guardian_declaration] = await Promise.all(
    (['profile_creation', 'terms', 'privacy', 'guardian_declaration'] as const).map((category) =>
      resolveConsentVersion({ network, brand, category, variant: 'u18' }),
    ),
  );
  if (profile_creation == null || terms == null || privacy == null || guardian_declaration == null) return null;
  return { profile_creation, terms, privacy, guardian_declaration };
}

const OWNER_CONTACT_UNVERIFIED = {
  error: 'OWNER_CONTACT_UNVERIFIED',
  message: 'Verify your phone or email before giving consent for a minor',
};

type IssueReq = FastifyRequest<{ Body: U18ProfileConsentBody }>;
type VerifyReq = FastifyRequest<{ Body: U18ProfileConsentVerifyBody }>;

export const u18_profile_consent: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/u18/profile-consent/issue', method: 'POST', preHandler: auth_middleware_if_enabled,
    config: { rbac: { access: 'signed_in' } },
    schema: { tags: ['consent'], body: U18ProfileConsentBodySchema, response: { 200: U18ProfileConsentResponseSchema } },
    handler: issue_handler,
  });
  fastify.route({
    url: '/u18/profile-consent/verify', method: 'POST', preHandler: auth_middleware_if_enabled,
    config: { rbac: { access: 'signed_in' } },
    schema: { tags: ['consent'], body: U18ProfileConsentVerifyBodySchema, response: { 200: U18ProfileConsentVerifyResponseSchema } },
    handler: verify_handler,
  });
  fastify.route({
    url: '/u18/profile-consent/precreate/issue', method: 'POST', preHandler: auth_middleware_if_enabled,
    config: { rbac: { access: 'signed_in' } },
    schema: { tags: ['consent'], body: U18ProfilePrecreateBodySchema, response: { 200: U18ProfilePrecreateResponseSchema } },
    handler: precreate_issue_handler,
  });
  fastify.route({
    url: '/u18/profile-consent/precreate/verify', method: 'POST', preHandler: auth_middleware_if_enabled,
    config: { rbac: { access: 'signed_in' } },
    schema: { tags: ['consent'], body: U18ProfilePrecreateVerifyBodySchema, response: { 200: U18ProfilePrecreateVerifyResponseSchema } },
    handler: precreate_verify_handler,
  });
  fastify.route({
    url: '/u18/profile-consent/finalize', method: 'POST', preHandler: auth_middleware_if_enabled,
    config: { rbac: { access: 'signed_in' } },
    schema: { tags: ['consent'], body: U18ProfileFinalizeBodySchema, response: { 200: U18ProfileFinalizeResponseSchema } },
    handler: finalize_handler,
  });
};

/**
 * The subject is a minor now and the domain is guardian-gated. Shared by the
 * pre-create issue/verify handlers, which run before any item exists.
 */
async function assertMinorGatedDomain(userId: string, subjectBirthYear: number, network: string, domain: string) {
  const now = new Date();
  if (subjectBirthYear > now.getUTCFullYear() || !isMinorBirthYear(subjectBirthYear, now)) {
    return { ok: false as const, code: 'NOT_A_MINOR', status: 409 };
  }
  if (!(await isEligibleGuardianAccount(userId))) {
    return { ok: false as const, code: GUARDIAN_MUST_BE_ADULT.error, status: 409 };
  }
  const networkConfig = await getNetworkConfigById(network);
  if (!guardianConsentRequired(networkConfig, domain)) {
    return { ok: false as const, code: 'NOT_GATED', status: 409 };
  }
  return { ok: true as const };
}

const precreate_issue_handler = async (
  request: FastifyRequest<{ Body: U18ProfilePrecreateBody }>,
  reply: FastifyReply,
) => {
  const userId = request.user?.id;
  if (!userId) return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authenticated user is required' });
  const body = request.body;
  if (!apiConfig.served_domains.some((b) => b.network === body.network)) {
    return reply.code(400).send({ error: 'UNKNOWN_NETWORK', message: `Network "${body.network}" is not served` });
  }
  const check = await assertMinorGatedDomain(userId, body.subject_birth_year, body.network, body.item_domain);
  if (!check.ok) return reply.code(check.status).send({ error: check.code, message: check.code });

  const contact = await getOwnerOtpContact(userId);
  if (!contact) return reply.code(409).send(OWNER_CONTACT_UNVERIFIED);
  const parentName = contact.name;

  let sentTo: string;
  try {
    ({ sentTo } = await issueGuardianOtp({
      scope: precreateScope(userId, body.network, body.item_domain),
      contact: contact.contact,
      contactType: contact.contactType,
      scenario: { kind: 'profile' },
      variables: { ...(parentName ? { parentName } : {}), domain: body.item_domain },
      log: request.log,
    }));
  } catch (err) {
    const r = guardianOtpErrorReply(err);
    if (r) return reply.code(r.status).send({ error: r.error, message: r.message });
    request.log.error({ err }, 'Failed to issue pre-create profile-consent OTP');
    return reply.code(500).send({ error: 'OTP_SEND_FAILED', message: 'Failed to send guardian OTP' });
  }
  return reply.code(200).send({ otpSent: true, sent_to: sentTo });
};

const precreate_verify_handler = async (
  request: FastifyRequest<{ Body: U18ProfilePrecreateVerifyBody }>,
  reply: FastifyReply,
) => {
  const userId = request.user?.id;
  if (!userId) return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authenticated user is required' });
  const body = request.body;
  if (!apiConfig.served_domains.some((b) => b.network === body.network)) {
    return reply.code(400).send({ error: 'UNKNOWN_NETWORK', message: `Network "${body.network}" is not served` });
  }
  const check = await assertMinorGatedDomain(userId, body.subject_birth_year, body.network, body.item_domain);
  if (!check.ok) return reply.code(check.status).send({ error: check.code, message: check.code });

  const scope = precreateScope(userId, body.network, body.item_domain);
  try {
    await assertVerifyAttemptAllowed(scope);
  } catch (err) {
    const r = guardianOtpErrorReply(err);
    if (r) return reply.code(r.status).send({ error: r.error, message: r.message });
    request.log.error({ err }, 'pre-create verify attempt check failed');
    return reply.code(500).send({ error: 'OTP_VERIFY_FAILED', message: 'Failed to check verify attempts' });
  }

  const ok = await verifyGuardianOtp({ scope, otp: body.otp });
  if (!ok) return reply.code(400).send({ error: 'INVALID_OTP', message: 'OTP is invalid or expired' });

  // Token proves a guardian OTP was verified for a not-yet-created profile in
  // this (network, domain); `finalize` consumes it once the item exists.
  // The token holds the verified birth year: finalize accepts only a profile
  // created with that same subject.
  await redis.set(
    precreateTokenKey(userId, body.network, body.item_domain),
    String(body.subject_birth_year),
    'EX',
    PRECREATE_TOKEN_TTL_SEC,
  );
  return reply.code(200).send({ verified: true });
};

const finalize_handler = async (
  request: FastifyRequest<{ Body: U18ProfileFinalizeBody }>,
  reply: FastifyReply,
) => {
  const userId = request.user?.id;
  if (!userId) return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authenticated user is required' });
  const body = request.body;
  if (!apiConfig.served_domains.some((b) => b.network === body.network)) {
    return reply.code(400).send({ error: 'UNKNOWN_NETWORK', message: `Network "${body.network}" is not served` });
  }
  const check = await assertOwnedMinorItem(userId, body);
  if (!check.ok) return reply.code(check.status).send({ error: check.code, message: check.code });

  // Atomically consume the pre-create token (guardian OTP must have verified
  // before creating this item). getdel is single round-trip, so two concurrent
  // finalizes can't both consume one verification (double-promote on one OTP).
  const tokenKey = precreateTokenKey(userId, body.network, body.item_domain);
  const token = await redis.getdel(tokenKey);
  if (!token) {
    return reply.code(409).send({ error: 'GUARDIAN_PRECREATE_REQUIRED', message: 'Guardian OTP not verified for this profile creation' });
  }
  if (token !== String(check.subjectBirthYear)) {
    return reply.code(409).send({
      error: 'SUBJECT_BIRTH_YEAR_MISMATCH',
      message: "The profile's birth year differs from the one the guardian confirmed",
    });
  }

  const versions = await resolveGuardianVersions(body.network, body.brand);
  if (versions === null) {
    // Put the token back so a config fix + retry can still finalize.
    await redis.set(tokenKey, token, 'EX', PRECREATE_TOKEN_TTL_SEC);
    return reply.code(400).send({ error: 'CONSENT_VERSION_UNCONFIGURED', message: 'u18 consent documents not configured' });
  }

  let result: PromotionResult = { promoted: false, blockedByLiveLimit: false };
  try {
    await db.transaction(async (tx) => {
      result = await recordGuardianProfileConsentAndPromote(tx, {
        userId, itemId: body.item_id, network: body.network, brand: body.brand, versions,
        actor: requestActor(request),
      });
    });
  } catch (err) {
    request.log.error({ err }, 'Failed to finalize guardian profile consent');
    await redis.set(tokenKey, token, 'EX', PRECREATE_TOKEN_TTL_SEC); // allow retry
    return reply.code(500).send({ error: 'CONSENT_WRITE_FAILED', message: 'Failed to record guardian profile consent' });
  }
  if (result.promoted) await afterGuardianPromotion(body, request.log);
  return reply.code(200).send({ promoted: result.promoted, ...liveLimitMessage(result) });
};

const issue_handler = async (request: IssueReq, reply: FastifyReply) => {
  const userId = request.user?.id;
  if (!userId) return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authenticated user is required' });
  const body = request.body;
  if (!apiConfig.served_domains.some((b) => b.network === body.network)) {
    return reply.code(400).send({ error: 'UNKNOWN_NETWORK', message: `Network "${body.network}" is not served` });
  }
  const check = await assertOwnedMinorItem(userId, body);
  if (!check.ok) return reply.code(check.status).send({ error: check.code, message: check.code });
  const contact = await getOwnerOtpContact(userId);
  if (!contact) return reply.code(409).send(OWNER_CONTACT_UNVERIFIED);
  const parentName = contact.name;
  let sentTo: string;
  try {
    ({ sentTo } = await issueGuardianOtp({
      scope: profileScope(userId, body.item_id),
      contact: contact.contact,
      contactType: contact.contactType,
      scenario: { kind: 'profile' },
      variables: { ...(parentName ? { parentName } : {}), domain: body.item_domain },
      log: request.log,
    }));
  } catch (err) {
    const r = guardianOtpErrorReply(err);
    if (r) return reply.code(r.status).send({ error: r.error, message: r.message });
    request.log.error({ err }, 'Failed to issue profile-consent OTP');
    return reply.code(500).send({ error: 'OTP_SEND_FAILED', message: 'Failed to send guardian OTP' });
  }
  return reply.code(200).send({ otpSent: true, sent_to: sentTo });
};

const verify_handler = async (request: VerifyReq, reply: FastifyReply) => {
  const userId = request.user?.id;
  if (!userId) return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Authenticated user is required' });
  const body = request.body;
  if (!apiConfig.served_domains.some((b) => b.network === body.network)) {
    return reply.code(400).send({ error: 'UNKNOWN_NETWORK', message: `Network "${body.network}" is not served` });
  }
  const check = await assertOwnedMinorItem(userId, body);
  if (!check.ok) return reply.code(check.status).send({ error: check.code, message: check.code });
  const scope = profileScope(userId, body.item_id);
  try {
    await assertVerifyAttemptAllowed(scope);
  } catch (err) {
    const r = guardianOtpErrorReply(err);
    if (r) return reply.code(r.status).send({ error: r.error, message: r.message });
    request.log.error({ err }, 'verify attempt check failed');
    return reply.code(500).send({ error: 'OTP_VERIFY_FAILED', message: 'Failed to check verify attempts' });
  }
  // Resolve version BEFORE consuming the single-use OTP.
  const versions = await resolveGuardianVersions(body.network, body.brand);
  if (versions === null) return reply.code(400).send({ error: 'CONSENT_VERSION_UNCONFIGURED', message: 'u18 consent documents not configured' });

  const ok = await verifyGuardianOtp({ scope, otp: body.otp });
  if (!ok) return reply.code(400).send({ error: 'INVALID_OTP', message: 'OTP is invalid or expired' });

  let result: PromotionResult = { promoted: false, blockedByLiveLimit: false };
  try {
    await db.transaction(async (tx) => {
      result = await recordGuardianProfileConsentAndPromote(tx, {
        userId, itemId: body.item_id, network: body.network, brand: body.brand, versions,
        actor: requestActor(request),
      });
    });
  } catch (err) {
    request.log.error({ err }, 'Failed to write guardian profile consent');
    return reply.code(500).send({ error: 'CONSENT_WRITE_FAILED', message: 'Failed to record guardian profile consent' });
  }
  if (result.promoted) await afterGuardianPromotion(body, request.log);
  return reply.code(200).send({ verified: true, promoted: result.promoted, ...liveLimitMessage(result) });
};

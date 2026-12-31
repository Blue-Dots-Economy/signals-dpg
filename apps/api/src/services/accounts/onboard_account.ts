import { randomUUID } from 'node:crypto';
import type { LedgerContext } from '@/services/consent/ledger';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { defaultAggregatorFor } from '@/services/aggregator/default_aggregator';
import type { DbOrTx } from '@/services/item_service';
import { createParticipantKeycloakIdentity } from '@/services/auth/participant_identity';
import { insertLocalUser } from '@/services/auth/user_writer';
import {
  deleteAccount,
  findAccountByEmail,
  findAccountByPhone,
  updateAccount,
  updateAccountIfVersion,
  type AccountRow,
} from '@/services/accounts/account_store';
import {
  recordParticipantConsent,
  promoteEligibleDraftsForUser,
  type ComplianceEntry,
} from '@/services/participant_consent';
import { isMinor } from '@/services/minor';
import type { ItemEventKey } from '@/utils/publish_item_event';
import { custodianOfNewProfile, type CoordinatorScope, type Custodian } from '@/services/authz/profile_reach';

/**
 * Account onboarding shared by `POST /admin/participant` and `POST /accounts`:
 * find an account by contact, create one (local row, onboarding columns,
 * consent, then the Keycloak identity), write age and consent on an existing
 * one, and send the aggregator-init email.
 */

/** The surface a participant was onboarded through (`users.onboarded_via`). */
export type OnboardingChannel = 'bulk' | 'link' | 'voice' | 'self';

export type OnboardingFields = {
  phone_norm: string | null;
  age: number | undefined;
  /**
   * The org and coordinator that own this participant, or null when nobody
   * does yet. Not always the caller: a `network_service` caller resolves the
   * instance's default instead (see `resolveOnboardingOwner`).
   */
  owner: Custodian | null;
  /** True when `owner` came from the default rather than a real onboarding act. */
  onboarded_by_default: boolean;
  channel: OnboardingChannel;
  source_id: string | undefined;
  /**
   * The domain this participant is being onboarded into, when the caller named
   * one. Recorded on `users.domains`, which the profile form's domain picker
   * reads.
   *
   * Undefined for an aggregator caller that omits `domain` on the account-only
   * path; the column then stays empty.
   */
  domain: string | undefined;
  now: Date;
};

export interface OnboardingOwner {
  owner: Custodian | null;
  onboarded_by_default: boolean;
}

/** A non-aggregator caller omitted `domain`, so no default can be resolved. */
export const DOMAIN_REQUIRED_FOR_DEFAULT = {
  error: 'DOMAIN_REQUIRED' as const,
  message:
    'domain is required when acting on behalf of a non-aggregator org: it selects which default aggregator owns the participant',
};

/**
 * Who owns a participant created through this route.
 *
 * An aggregator caller owns the participants it onboards. A `network_service`
 * caller (e.g. the network-hosted voice agent) is not an aggregator, so the
 * participant falls back to the default aggregator nominated for the
 * (network, domain) binding, or stays untagged when none is nominated.
 *
 * `domain` is required on that branch even though the request schema defaults
 * it to `'seeker'`: defaults are per (network, domain), so a silent `'seeker'`
 * fallback would hand a provider participant, and the right to decrypt their
 * PII, to the seeker aggregator.
 *
 * Works in `account_only` mode too, since `domain` is a top-level body field.
 *
 * @returns the resolved owner, or the refusal: no `domain` for a default, or
 *   an aggregator call that names no coordinator.
 */
export function resolveOnboardingOwner(
  acting: { org_id: string; org_type: 'aggregator' | 'network_service'; scope: CoordinatorScope },
  network: string,
  domain: string | undefined,
  log: FastifyBaseLogger,
): OnboardingOwner | { refusal: 'domain' | 'coordinator' } {
  if (acting.org_type === 'aggregator') {
    const owner = custodianOfNewProfile(acting);
    return owner === null ? { refusal: 'coordinator' } : { owner, onboarded_by_default: false };
  }

  if (!domain) return { refusal: 'domain' };

  const fallback = defaultAggregatorFor(network, domain);
  if (fallback === null) {
    log.info(
      { acting_org_id: acting.org_id, org_type: acting.org_type, network, domain },
      'participant: no default aggregator nominated for this binding — participant left untagged',
    );
    return { owner: null, onboarded_by_default: false };
  }
  return { owner: fallback, onboarded_by_default: true };
}

const buildOnboardingSet = (f: OnboardingFields) => ({
  // Age snapshot: integrating DPGs derive it from the birth year; no birth date
  // is accepted. Consent booleans are not written here; consent lives in the
  // ledger.
  age: f.age ?? null,
  onboardedByOrgId: f.owner?.org_id ?? null,
  onboardedByCoordinatorId: f.owner?.coordinator_id ?? null,
  onboardedByDefault: f.onboarded_by_default,
  onboardedVia: f.channel,
  onboardedSourceId: f.source_id ?? null,
  onboardedAt: f.now,
  // Only when the caller named a domain — never write an empty array, which
  // would read as "locked to nothing" rather than "not yet decided".
  ...(f.domain ? { domains: [f.domain] } : {}),
});

export type SignUpResult =
  | { ok: true; user_id: string }
  | {
      ok: false;
      statusCode: number;
      error: string;
      message: string;
      /**
       * A typed client error's curated extras (e.g. INVALID_ITEM_STATE's
       * per-field `fields`), merged into the error body — the same body the
       * existing-user branches return via replyItemWriteFailure.
       */
      details?: Record<string, unknown>;
    };

/** Postgres unique violation (23505), by code or message. */
function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string }; message?: string } | null;
  const pg_code = e?.code ?? e?.cause?.code;
  const message = String(e?.message ?? '');
  return (
    pg_code === '23505' ||
    message.includes('duplicate key value') ||
    message.includes('unique constraint')
  );
}

/**
 * Creates the participant's local `user` row with its onboarding columns, runs
 * the caller's `withinTx` work in the same transaction, then mints the Keycloak
 * identity. A failure inside the transaction rolls everything back, so there is
 * no orphan row to clean up. Used by `account_only` (new user) and
 * `create_new_user`.
 */
export async function signUpAndOnboardUser(params: {
  /** The participant's real email, or null for a phone-only participant. Never a synthesised address. */
  email_norm: string | null;
  name: string;
  fields: OnboardingFields;
  log: FastifyBaseLogger;
  /** Audit identity for the new account: `service:<client_id>` or `account:<uuid>`. */
  actor: string;
  /**
   * Caller-specific work — consent, and the profile item for `create_new_user`.
   * Runs inside the transaction that carries the onboarding columns. Must throw
   * on failure.
   */
  withinTx: (tx: DbOrTx, user_id: string) => Promise<void>;
}): Promise<SignUpResult> {
  const { email_norm, name, fields, log, actor, withinTx } = params;

  // Signals owns the id, and it must be a bare UUID because it becomes the
  // Keycloak `sub` (enforced by insertLocalUser).
  const user_id: string = randomUUID();

  try {
    await db.transaction(async (tx) => {
      // The row and its onboarding columns in one insert. Consent is recorded
      // in the ledger by `withinTx`, not as user columns.
      const written = await insertLocalUser(
        {
          id: user_id,
          name,
          email: email_norm,
          // Onboarding by an aggregator proves nothing about the identifier;
          // the OTP login is what verifies it.
          emailVerified: false,
          phoneNumber: fields.phone_norm,
          phoneNumberVerified: false,
          actor,
          extra: buildOnboardingSet(fields),
        },
        log,
        tx
      );

      // Thrown so the transaction rolls back; classified by the catch below.
      if (!written.ok) throw onboardWriteError(written.code, written.message);
      // Onboarding never adopts an account it did not create: one that appeared
      // between the lookup and this write is the same conflict as a taken identifier.
      if (!written.created) {
        throw onboardWriteError('IDENTITY_CONFLICT', 'email or phone already in use');
      }

      await withinTx(tx, user_id);
    });
  } catch (updateErr: unknown) {
    // No orphan cleanup here: the row was written inside the transaction that
    // just rolled back, so a delete could only be a no-op or remove a different
    // row that reused the id.
    return classifyOnboardFailure(updateErr, log);
  }

  // The realm identity comes last, once the local row is committed. Without a
  // realm user the participant could never sign in, so a failure here fails the
  // whole request: the committed local row is deleted so the caller can retry.
  const identity = await createParticipantKeycloakIdentity({
    userId: user_id,
    name,
    // The real email or null, never a placeholder: a fake address would become
    // the realm username and match no lookup on either side.
    email: email_norm,
    phoneNumber: fields.phone_norm,
    log,
  });

  if (!identity.ok) {
    await deleteOrphanUser(
      user_id,
      log,
      { identity_error: identity.code },
      'cleaned up orphan user after the Keycloak identity could not be created',
    );

    return {
      ok: false,
      statusCode: identity.code === 'IDENTITY_CONFLICT' ? 409 : 500,
      error: identity.code,
      message: identity.message,
    };
  }

  return { ok: true, user_id };
}

/** The route's response for a failed account write, as a throwable for the transaction. */
function onboardWriteError(
  code: 'IDENTITY_CONFLICT' | 'CONTACT_REQUIRED' | 'USER_WRITE_FAILED',
  message: string,
): Error {
  if (code === 'IDENTITY_CONFLICT') {
    return Object.assign(new Error(message), { statusCode: 409, errorCode: 'USER_ALREADY_EXISTS' });
  }
  if (code === 'CONTACT_REQUIRED') {
    return Object.assign(new Error('either email or phone_number is required'), {
      statusCode: 400,
      errorCode: 'MISSING_IDENTIFIER',
    });
  }
  return Object.assign(new Error(message), { statusCode: 500, errorCode: 'ONBOARD_FAILED' });
}

/** Best-effort orphan removal; a failed delete is logged for manual cleanup. */
async function deleteOrphanUser(
  user_id: string,
  log: FastifyBaseLogger,
  warnFields: Record<string, unknown>,
  warnMessage: string,
): Promise<void> {
  try {
    await deleteAccount(user_id);
    log.warn({ orphan_user_id: user_id, ...warnFields }, warnMessage);
  } catch (cleanupErr) {
    log.error(
      { cleanupErr, orphan_user_id: user_id },
      'failed to clean up orphan user — manual cleanup needed',
    );
  }
}

/** Turns a transaction/update failure into the route's typed failure shape. */
function classifyOnboardFailure(
  updateErr: unknown,
  log: FastifyBaseLogger,
): Extract<SignUpResult, { ok: false }> {
  const e = updateErr as {
    code?: string;
    message?: string;
    cause?: { code?: string };
    statusCode?: number;
    errorCode?: string;
    details?: Record<string, unknown>;
  } | null;

  // Propagate typed service errors (e.g. from create_profile_item, or the
  // insert failure re-thrown above). A client error keeps its curated details
  // (INVALID_ITEM_STATE's `fields`), so a new participant's rejection carries
  // the same body as an existing participant's.
  if (e?.statusCode && e?.errorCode) {
    const isClientError = e.statusCode >= 400 && e.statusCode < 500;
    return {
      ok: false,
      statusCode: e.statusCode,
      error: e.errorCode,
      message: e.message ?? 'request rejected',
      ...(isClientError && e.details ? { details: e.details } : {}),
    };
  }

  if (isUniqueViolation(updateErr)) {
    return {
      ok: false,
      statusCode: 409,
      error: 'USER_ALREADY_EXISTS',
      message: 'email or phone already in use (race)',
    };
  }

  log.error({ err: updateErr }, 'participant onboard failed');
  return {
    ok: false,
    statusCode: 500,
    error: 'ONBOARD_FAILED',
    message: 'could not onboard participant',
  };
}

/** Resolve the participant by either identifier, email first. */
export async function findAccountByContact(
  email_norm: string | null,
  phone_norm: string | null,
): Promise<AccountRow | null> {
  const byEmail = email_norm ? await findAccountByEmail(email_norm) : null;
  if (byEmail) return byEmail;
  return phone_norm ? findAccountByPhone(phone_norm) : null;
}

/** The participant matched by email and phone, or a mismatch when they name two different accounts. */
export type ContactMatch = { kind: 'found'; account: AccountRow | null } | { kind: 'mismatch' };

/**
 * Resolve the participant by both identifiers (#1038). An email and a phone
 * that belong to two different accounts are a mismatch, never a match for
 * either, so an onboarding caller cannot attach data to the wrong person.
 *
 * @param email_norm - Normalised email, or null.
 * @param phone_norm - Normalised phone, or null.
 * @returns The account (null when neither identifier is known), or a mismatch.
 */
export async function matchAccountByContact(
  email_norm: string | null,
  phone_norm: string | null,
): Promise<ContactMatch> {
  const [byEmail, byPhone] = await Promise.all([
    email_norm ? findAccountByEmail(email_norm) : null,
    phone_norm ? findAccountByPhone(phone_norm) : null,
  ]);
  if (byEmail && byPhone && byEmail.id !== byPhone.id) return { kind: 'mismatch' };
  return { kind: 'found', account: byEmail ?? byPhone };
}

/** The 409 every onboarding route answers for a {@link ContactMatch} mismatch. */
export const IDENTITY_MISMATCH = {
  status: 409,
  error: 'IDENTITY_MISMATCH',
  message: 'The email and phone number belong to two different users',
} as const;

/** The account changed since the caller read it (`If-Match` no longer matches). */
export class StaleAccountVersionError extends Error {
  constructor() {
    super('account version changed');
    this.name = 'StaleAccountVersionError';
  }
}

/**
 * Writes age and account-level consent on an existing account in one
 * transaction, then promotes the drafts the new age unblocks. Throws on a
 * failed write; the caller publishes `promotedDrafts` after it returns, never
 * inside the transaction.
 */
export async function writeExistingAccountState(params: {
  account: AccountRow;
  age: number | undefined;
  compliance: ComplianceEntry[] | undefined;
  network: string;
  channel: OnboardingChannel;
  actor: string;
  ledger: LedgerContext;
  /** When set, the age write applies only at this row version, else {@link StaleAccountVersionError}. */
  expectedVersion?: number;
}): Promise<{ consent_recorded: number; promotedDrafts: ItemEventKey[]; blockedByLiveLimit: boolean }> {
  const { account, age, compliance, network, channel, actor, ledger, expectedVersion } = params;
  let consent_recorded = 0;
  // Drafts promoted as a side effect of the age write. Age is user-level, so it
  // can unblock several of the user's profiles at once.
  let promotedDrafts: ItemEventKey[] = [];
  let blockedByLiveLimit = false;
  const hasCompliance = Boolean(compliance && compliance.length > 0);
  if (!hasCompliance && age == null) return { consent_recorded, promotedDrafts, blockedByLiveLimit };

  await db.transaction(async (tx) => {
    if (age != null && expectedVersion !== undefined) {
      const applied = await updateAccountIfVersion(account.id, expectedVersion, { age }, actor, tx);
      if (!applied) throw new StaleAccountVersionError();
    } else if (age != null) {
      await updateAccount(account.id, { age }, actor, tx);
    }
    if (hasCompliance) {
      const consent = await recordParticipantConsent(tx, {
        compliance,
        userId: account.id,
        network,
        brand: null,
        channel,
        acceptedAt: new Date(),
        actor,
        ledger,
      });
      consent_recorded = consent.recorded;
    }
    if (age != null) {
      const sweep = await promoteEligibleDraftsForUser(tx, account.id, actor);
      promotedDrafts = sweep.promoted;
      // No profile named: say so only when this age could have unblocked a
      // draft (none on file, or a minor's), not for drafts the limit was
      // already holding before this call.
      const ageWasBlocking = account.age == null || isMinor(account.age);
      blockedByLiveLimit = ageWasBlocking && sweep.blockedItemIds.length > 0;
    }
  });
  return { consent_recorded, promotedDrafts, blockedByLiveLimit };
}

/**
 * Aggregator-onboarding initiation email, new accounts only. Every onboarding
 * channel (bulk, link, QR, voice) creates accounts through this module, so this
 * is the single place the "activate your account" email is sent. Welcome is
 * never sent for these users: their local row already exists, so
 * provisioning.createMirror is skipped on first login.
 * `actingOrgType: 'aggregator'` is hard-coded so a network_service onboard also
 * gets the initiation email (its copy then names an aggregator, which is
 * accepted).
 * Fire-and-forget, lazy-imported to keep the notification chain off the
 * routes' static graph.
 */
export function notifyAggregatorInit(params: {
  log: FastifyBaseLogger;
  actingOrgId: string | null;
  userId: string;
  network: string;
  domain: string;
}): void {
  const { log, actingOrgId: orgId, userId, network, domain } = params;
  void (async () => {
    const [{ dispatchItemLifecycleNotification }, { resolveOrgName }] = await Promise.all([
      import('@/notifications/notify_item_lifecycle'),
      import('@/notifications/resolve_owner'),
    ]);
    // Name the onboarding org in the email; fall back (dispatcher → network
    // brand) when it can't be resolved.
    const aggregatorOrgName = orgId ? await resolveOrgName(orgId) : null;
    await dispatchItemLifecycleNotification(
      { op: 'create', ownerId: userId, domain, network, actingOrgType: 'aggregator', aggregatorOrgName },
      log,
    );
  })().catch((err) => log.warn({ err }, 'aggregator-init notify failed'));
}

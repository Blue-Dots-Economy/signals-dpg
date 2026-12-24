/**
 * Keycloak sign-in → local account. Keycloak owns credentials; this module runs
 * when a human's token reaches signals: the channel gate (LOGIN_CHANNELS), the
 * self-signup gate (SELF_SIGNUP_MODE), the account (through the account store),
 * the `member` row, and the refusal of a minor's account (`MINOR_ACCOUNT`).
 *
 * A person's account id is their `sub`, and the account's sign-in identity is
 * that same `sub`, so `items.created_by` and every `*_owner` column keep
 * pointing at the same UUIDs. Never mint a fresh id for an account that exists.
 *
 * Under SELF_SIGNUP_MODE=gated, participants are created by an admin
 * (POST /api/v1/admin/participant), so a token whose `sub` has no identity must
 * not get an account. This is the only place an account is created from a
 * login.
 *
 * Expected failures return a discriminated result; nothing here throws for them.
 */

import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { member as memberTable, organization as organizationTable } from '@api/db/postgres/schema/auth';
import { normalizeE164Phone } from '@dpg/schemas';
import { authConfig } from '@/config';
import { hasPendingMinorLink } from '@/services/auth/minor_link';
import { readMinorSignupMark } from '@/services/auth/participant_identity';
import { sendWelcomeNotifications } from '@/notifications/welcome';
import { takeSignupExtras } from '@/services/auth/signup_extras';
import { insertLocalUser } from '@/services/auth/user_writer';
import {
  findAccountByEmail,
  findAccountById,
  findAccountByPhone,
  findAccountBySubject,
  readContact,
  updateAccount,
  updateContact,
} from '@/services/accounts/account_store';
import type { AccountPatch, AccountRow, ContactDetails, IdentityRow } from '@/services/accounts/account_store';
import { tagUserForDomain } from '@/services/aggregator/default_aggregator';
import { isMinor } from '@/services/minor';
import { actingOrgGrant, grantIsWildcard } from '@/utils/keycloak_token';
import type { KeycloakClaims } from '@/utils/keycloak_token';
import { randomUUID } from 'node:crypto';
import { minorSessionsGate } from '@/services/auth/minor_sessions';

/** The shape the auth middleware puts on `request.user`. */
export interface ProvisionedUser {
  id: string;
  email: string;
  name: string;
  role?: string | null;
}

export type ProvisioningErrorCode =
  /** The identifier channel in the token is not enabled on this instance. */
  | 'LOGIN_CHANNEL_DISABLED'
  /** Gated instance, and this subject has no local row to log into. */
  | 'SELF_SIGNUP_DISABLED'
  /** The account is banned. */
  | 'USER_BANNED'
  /** The account's stored age is a minor's: a parent or guardian signs in for them (#1095). */
  | 'MINOR_ACCOUNT'
  /** A different account already owns this token's email/phone. */
  | 'IDENTITY_CONFLICT'
  /** The token carries no usable identifier at all. */
  | 'NO_IDENTIFIER'
  /** A minor sign-up is waiting on this login; it finishes only in the browser that started it. */
  | 'MINOR_SIGNUP_PENDING'
  /** A child row's login while MINOR_SESSIONS_ENABLED is off. */
  | 'MINOR_SESSIONS_DISABLED'
  /** A minor sign-up's realm user whose sign-up was not finished in time. */
  | 'MINOR_SIGNUP_EXPIRED'
  /** Unexpected database failure. */
  | 'PROVISIONING_FAILED';

export type ProvisioningResult =
  | { ok: true; user: ProvisionedUser; created: boolean }
  | { ok: false; code: ProvisioningErrorCode; message: string };

/**
 * Resolve the organization a human token says its subject belongs to.
 *
 * Reads the `signals_acting_orgs` grant: the `signals-ui` mapper emits the
 * `signalstack_org_id` user attribute under that claim name, and no client
 * emits a `signalstack_org_id` claim. For a human the grant is their single
 * org; service tokens never reach here (`resolve_session.ts` routes them to
 * `resolveServiceAccount` first).
 *
 * Adopted only when the grant names exactly one concrete org. A wildcard or
 * multi-org grant says what a caller may act for, not what they are a member
 * of, and guessing would silently join people to orgs.
 */
function orgIdFromGrant(claims: KeycloakClaims): string | null {
  const grant = actingOrgGrant(claims);
  if (grant?.length !== 1 || grantIsWildcard(grant)) return null;
  return grant[0];
}

const PLACEHOLDER_NAME = 'user';

/** The identity a token asserts, reduced to what the account stores. */
interface TokenIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  /**
   * The phone claim as sent, trimmed. The channel gate, the parked signup
   * details, guardian capture and the welcome each key or normalise on this
   * themselves.
   */
  phoneNumber: string | null;
  /**
   * The claim in E.164, or null when it cannot be one. A phone attribute that
   * does not normalise must not block sign-in, so it counts as absent for the
   * clash check and the contact sync.
   */
  phoneE164: string | null;
  phoneNumberVerified: boolean;
  name: string;
  orgId: string | null;
}

function readIdentity(claims: KeycloakClaims): TokenIdentity {
  const email = claims.email?.trim().toLowerCase() || null;
  const phoneNumber = claims.phone_number?.trim() || null;

  // Keycloak splits the name; signals stores one column. Prefer `name` (set
  // when a full-name mapper is configured), then the parts, then 'user'.
  const joined = [claims.given_name, claims.family_name]
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .join(' ')
    .trim();
  const name = claims.name?.trim() || joined || PLACEHOLDER_NAME;

  return {
    sub: claims.sub,
    email,
    emailVerified: claims.email_verified === true,
    phoneNumber,
    phoneE164: phoneNumber === null ? null : normalizeE164Phone(phoneNumber),
    // Keycloak stores this as a user attribute, so it can arrive as a string.
    phoneNumberVerified:
      claims.phone_number_verified === true || claims.phone_number_verified === 'true',
    name,
    orgId: orgIdFromGrant(claims),
  };
}

/**
 * Channel gate: at least one token identifier must be on an enabled channel.
 * A user with both email and phone on an email-only instance passes; a
 * phone-only user on LOGIN_CHANNELS=email is refused rather than
 * half-provisioned.
 */
function channelAllowed(identity: TokenIdentity): boolean {
  const channels = authConfig.login_channels;
  if (identity.email && channels.includes('email')) return true;
  if (identity.phoneNumber && channels.includes('phone')) return true;
  return false;
}

/**
 * Resolve a Keycloak token's subject to its account, creating the account on
 * first sign-in. Returns the account shaped for `request.user`.
 *
 * Callers pass a logger so the side-effecting steps (org join, guardian
 * materialization) can report failures without being able to fail the login.
 */
export async function provisionUserFromClaims(
  claims: KeycloakClaims,
  log: FastifyBaseLogger,
  identityRow?: IdentityRow,
): Promise<ProvisioningResult> {
  const identity = readIdentity(claims);
  const refused = tokenGateRefusal(identity);
  if (refused) return refused;

  if (identityRow?.role === 'child') {
    const gate = minorSessionsGate();
    if (!gate.ok) return gate;
    return resolveChildLogin(identityRow, identity, log);
  }

  let existing: AccountRow | null;
  try {
    existing = await findAccountBySubject(identity.sub);
  } catch (err) {
    log.error({ err, sub: identity.sub }, 'provisioning: failed to read the account');
    return {
      ok: false,
      code: 'PROVISIONING_FAILED',
      message: 'Could not resolve the local user record',
    };
  }

  if (existing) {
    if (existing.banned) {
      return {
        ok: false,
        code: 'USER_BANNED',
        message: existing.banReason?.trim() || 'This account has been suspended.',
      };
    }
    if (existing.age !== null && isMinor(existing.age)) return minorAccountRefusal();

    const refreshed = await syncFromToken(existing, identity, log);
    if (!refreshed.ok) return refreshed;

    // Membership can be granted after the account exists, so this is checked
    // on every login, not just the first.
    await ensureOrgMembership(refreshed.user.id, identity, log);
    return refreshed;
  }

  return createFromToken(identity, log);
}

type Refusal = Extract<ProvisioningResult, { ok: false }>;

/** The token checks every human sign-in passes: an identifier, on an enabled channel. */
function tokenGateRefusal(identity: TokenIdentity): Refusal | null {
  if (!identity.email && !identity.phoneNumber) {
    return {
      ok: false,
      code: 'NO_IDENTIFIER',
      message: 'Token carries neither an email nor a phone number',
    };
  }
  if (!channelAllowed(identity)) {
    return {
      ok: false,
      code: 'LOGIN_CHANNEL_DISABLED',
      message:
        'None of this account’s login identifiers use a channel enabled on this instance.',
    };
  }
  return null;
}

/** Reads an existing account an identity row points at; refuses a missing or banned one. */
async function loadUsableAccount(
  accountId: string,
  identity: TokenIdentity,
  log: FastifyBaseLogger,
): Promise<{ ok: true; account: AccountRow } | Refusal> {
  let found: AccountRow | null;
  try {
    found = await findAccountById(accountId);
  } catch (err) {
    log.error({ err, sub: identity.sub }, 'provisioning: failed to read the account');
    return { ok: false, code: 'PROVISIONING_FAILED', message: 'Could not resolve the local user record' };
  }
  if (!found) {
    log.error({ sub: identity.sub }, 'provisioning: identity row has no account');
    return { ok: false, code: 'PROVISIONING_FAILED', message: 'Could not resolve the local user record' };
  }
  if (found.banned) {
    return {
      ok: false,
      code: 'USER_BANNED',
      message: found.banReason?.trim() || 'This account has been suspended.',
    };
  }
  return { ok: true, account: found };
}

/**
 * The checks for a sign-in whose rows (account holder and children, all on
 * one account) are waiting for a choice: the same token gates as a sign-in,
 * and the shared account must exist and not be banned. Reads only.
 */
export async function checkSharedAccount(
  claims: KeycloakClaims,
  log: FastifyBaseLogger,
  accountId: string,
): Promise<{ ok: true } | Refusal> {
  const identity = readIdentity(claims);
  const refused = tokenGateRefusal(identity);
  if (refused) return refused;
  const loaded = await loadUsableAccount(accountId, identity, log);
  return loaded.ok ? { ok: true } : loaded;
}

/**
 * A child's sign-in acts as the guardian's account. The token's contact is
 * the child's, and the guardian account's stored age is not the child's, so
 * neither token sync nor the minor-account refusal applies, and no org
 * membership or signup extras are taken from this token. The session carries
 * no role: it is a plain participant whatever the guardian account holds.
 */
async function resolveChildLogin(
  row: IdentityRow,
  identity: TokenIdentity,
  log: FastifyBaseLogger,
): Promise<ProvisioningResult> {
  const loaded = await loadUsableAccount(row.userId, identity, log);
  if (!loaded.ok) return loaded;
  let details: ContactDetails | null;
  try {
    details = await readContact(loaded.account.id);
  } catch (err) {
    log.error({ err, sub: identity.sub }, 'provisioning: failed to read the guardian contact');
    return { ok: false, code: 'PROVISIONING_FAILED', message: 'Could not resolve the local user record' };
  }
  const guardian = loaded.account;
  return {
    ok: true,
    created: false,
    user: { id: guardian.id, email: details?.email ?? '', name: details?.name ?? '', role: null },
  };
}

/**
 * Bring an existing account's contact in line with the token.
 *
 * Keycloak is authoritative for email, phone, verified flags and a placeholder
 * name. Account columns (`domains`, `age`, onboarding attribution, `tags`) are
 * never touched here.
 *
 * `role` is not synced from realm roles: `users.role` is a signals-local
 * column, and overwriting it from a token without matching realm roles would
 * demote existing admins.
 */
async function syncFromToken(
  existing: AccountRow,
  identity: TokenIdentity,
  log: FastifyBaseLogger
): Promise<ProvisioningResult> {
  let details: ContactDetails | null;
  try {
    details = await readContact(existing.id);
  } catch (err) {
    log.error({ err, sub: identity.sub }, 'provisioning: failed to read the contact');
    return {
      ok: false,
      code: 'PROVISIONING_FAILED',
      message: 'Could not resolve the local user record',
    };
  }

  const patch = contactPatchFromToken(details, identity);
  const user: ProvisionedUser = {
    id: existing.id,
    email: patch.email ?? details?.email ?? '',
    name: patch.name ?? details?.name ?? '',
    role: existing.role,
  };

  if (Object.keys(patch).length === 0) {
    return { ok: true, user, created: false };
  }

  try {
    // The person's own token drives the change.
    const updated = await updateContact(existing.id, patch, `account:${existing.id}`);
    if (!updated.ok && updated.code === 'IDENTITY_CONFLICT') {
      // Keycloak moved this subject onto an email/phone another account
      // already holds. Refuse: merging two accounts would repoint domain data.
      log.error({ sub: identity.sub }, 'provisioning: token identifiers collide with another account');
      return {
        ok: false,
        code: 'IDENTITY_CONFLICT',
        message:
          'This account’s email or phone number is already registered to a different user.',
      };
    }
    if (!updated.ok) {
      log.error({ sub: identity.sub, code: updated.code }, 'provisioning: contact update refused');
      return {
        ok: false,
        code: 'PROVISIONING_FAILED',
        message: 'Could not update the local user record',
      };
    }
  } catch (err) {
    log.error({ err, sub: identity.sub }, 'provisioning: failed to update the contact');
    return {
      ok: false,
      code: 'PROVISIONING_FAILED',
      message: 'Could not update the local user record',
    };
  }

  return { ok: true, user, created: false };
}

type ContactPatch = Parameters<typeof updateContact>[1];

/**
 * Only what the token changes. Verified flags only ever turn on here, and a
 * phone flag is applied only with a phone the token actually names.
 */
function contactPatchFromToken(details: ContactDetails | null, identity: TokenIdentity): ContactPatch {
  const patch: ContactPatch = {};
  // The token email is lower-cased and email lookup is case-blind, so a stored
  // address differing only in case is the same one.
  if (identity.email && identity.email !== details?.email?.toLowerCase()) {
    patch.email = identity.email;
  }
  if (identity.emailVerified && (patch.email !== undefined || !details?.emailVerified)) {
    patch.emailVerified = true;
  }
  if (identity.phoneE164 !== null) {
    if (identity.phoneE164 !== details?.phone) patch.phone = identity.phoneE164;
    if (identity.phoneNumberVerified && (patch.phone !== undefined || !details?.phoneVerified)) {
      patch.phoneVerified = true;
    }
  }
  // Only fill a placeholder name — a name edited locally shouldn't be stomped
  // by Keycloak's placeholder on every request.
  if (identity.name !== PLACEHOLDER_NAME && (!details?.name || details.name === PLACEHOLDER_NAME)) {
    patch.name = identity.name;
  }
  return patch;
}

/**
 * A child's realm user from a minor sign-up whose link has gone: never an
 * ordinary account. The mark lives on the realm user, so it outlasts Redis.
 * The ordinary sign-up (`selfSignup`) clears a mark nothing uses any more.
 * Null when the subject may go on.
 */
async function expiredMinorSignupRefusal(
  identity: TokenIdentity,
  log: FastifyBaseLogger
): Promise<ProvisioningResult | null> {
  try {
    if ((await readMinorSignupMark(identity.sub)) === 'marked') {
      log.warn({ sub: identity.sub }, 'provisioning: refused a minor sign-up realm user with no pending link');
      return {
        ok: false,
        code: 'MINOR_SIGNUP_EXPIRED',
        message: 'This sign-up has expired. Sign up again to continue.',
      };
    }
  } catch (err) {
    log.error({ err, sub: identity.sub }, 'provisioning: could not read the minor sign-up mark');
    return { ok: false, code: 'PROVISIONING_FAILED', message: 'Could not verify the local user record' };
  }
  return null;
}

/**
 * An account holding these identifiers under a different id means the
 * Keycloak subject and the signals account have diverged. Never create a
 * second account; never rewrite the first one's id (domain data points at it).
 * Null when no other account holds them.
 */
async function identifierClashRefusal(
  identity: TokenIdentity,
  log: FastifyBaseLogger
): Promise<ProvisioningResult | null> {
  try {
    const [byEmail, byPhone] = await Promise.all([
      identity.email ? findAccountByEmail(identity.email) : null,
      identity.phoneE164 ? findAccountByPhone(identity.phoneE164) : null,
    ]);
    const clash = [byEmail, byPhone].find((found) => found !== null && found.id !== identity.sub);

    if (clash) {
      log.error(
        { sub: identity.sub, existing_user_id: clash.id },
        'provisioning: token subject does not match the local user holding its identifiers',
      );
      return {
        ok: false,
        code: 'IDENTITY_CONFLICT',
        message:
          'This email or phone number is already registered under a different account.',
      };
    }
  } catch (err) {
    log.error({ err, sub: identity.sub }, 'provisioning: identifier pre-check failed');
    return {
      ok: false,
      code: 'PROVISIONING_FAILED',
      message: 'Could not verify the local user record',
    };
  }
  return null;
}

/**
 * First sign-in for this subject: create the account.
 *
 * Two gates run before anything is written: the self-signup gate and a check
 * that no other account already owns these identifiers.
 */
async function createFromToken(
  identity: TokenIdentity,
  log: FastifyBaseLogger
): Promise<ProvisioningResult> {
  // A minor sign-up's realm user (or a shared contact's new guardian) must
  // not become an ordinary account on a login the sign-up did not finish.
  if (await hasPendingMinorLink(identity.sub)) {
    log.warn({ sub: identity.sub }, 'provisioning: refused to create an account while a minor sign-up is pending');
    return {
      ok: false,
      code: 'MINOR_SIGNUP_PENDING',
      message: 'Finish the sign-up in the browser where it was started.',
    };
  }
  // A gated instance creates participants through the admin path, which
  // writes the account itself; reaching here with no account means this
  // subject was not onboarded by signals.
  if (!authConfig.allow_self_signup) {
    log.warn(
      { sub: identity.sub },
      'provisioning: refused to create an account — self-signup is gated',
    );
    return {
      ok: false,
      code: 'SELF_SIGNUP_DISABLED',
      message:
        'Self sign-up is disabled on this instance. Please contact your administrator to get onboarded.',
    };
  }

  const refusal = (await expiredMinorSignupRefusal(identity, log)) ?? (await identifierClashRefusal(identity, log));
  if (refusal) return refusal;

  // `insertLocalUser` is shared with admin onboarding and rejects any id that
  // is not a bare UUID, since the primary key must be the Keycloak subject.
  const written = await insertLocalUser(
    {
      id: identity.sub,
      name: identity.name,
      email: identity.email,
      emailVerified: identity.emailVerified,
      phoneNumber: identity.phoneE164,
      phoneNumberVerified: identity.phoneNumberVerified,
      // The account creates itself at first sign-in. Age stays null here; it
      // is captured post-login, or written by signup extras / guardian
      // materialization below.
      actor: `account:${identity.sub}`,
    },
    log
  );

  if (!written.ok && written.code === 'CONTACT_REQUIRED') {
    // Only possible when the phone claim does not normalise and there is no
    // email: nothing usable to reach or identify the person by.
    log.warn({ sub: identity.sub }, 'provisioning: token has no usable email or phone');
    return {
      ok: false,
      code: 'NO_IDENTIFIER',
      message: 'Token carries neither an email nor a phone number',
    };
  }
  if (!written.ok) {
    return {
      ok: false,
      code: written.code === 'IDENTITY_CONFLICT' ? 'IDENTITY_CONFLICT' : 'PROVISIONING_FAILED',
      message: written.message,
    };
  }

  if (!written.created) {
    // Two concurrent first logins; the other one won. The org join is still
    // checked, as on every login.
    const row = written.existing;
    const details = await readContact(row.id);
    await ensureOrgMembership(row.id, identity, log);
    return {
      ok: true,
      user: {
        id: row.id,
        email: details?.email ?? '',
        name: details?.name ?? '',
        role: row.role ?? 'user',
      },
      created: false,
    };
  }

  const user: ProvisionedUser = {
    id: identity.sub,
    email: identity.email ?? '',
    name: identity.name,
    role: 'user',
  };

  // Apply what the self-signup form parked for this identifier: the Keycloak
  // identity exists before the account, so `domains` and age have nowhere to
  // go until now (see signup_extras.ts). Runs before guardian materialization
  // The returned domain tells the welcome mail which portal to link.
  const signup = await applySignupExtras(user.id, identity, log);
  if (signup.age !== null && isMinor(signup.age)) return minorAccountRefusal();
  const signupDomain = signup.domain;

  await ensureOrgMembership(user.id, identity, log);

  // Swallows each channel's failure internally; the try/catch is defence in
  // depth, since a welcome message must never be the reason a login fails.
  try {
    await sendWelcomeNotifications(
      {
        userId: user.id,
        name: user.name,
        email: identity.email,
        phoneNumber: identity.phoneNumber,
        phoneNumberVerified: identity.phoneNumberVerified,
      },
      log,
      signupDomain
    );
  } catch (err) {
    log.error({ err, user_id: user.id }, 'sendWelcomeNotifications failed');
  }

  return { ok: true, user, created: true };
}

function minorAccountRefusal(): ProvisioningResult {
  return {
    ok: false,
    code: 'MINOR_ACCOUNT',
    message: "A parent or guardian signs in and manages the profile of anyone aged 18 and under.",
  };
}

/**
 * Write the `member` row for a token that names an organization. Best-effort:
 * an unknown org or a failed insert is logged and skipped, never surfaced as a
 * login failure.
 */
async function ensureOrgMembership(
  userId: string,
  identity: TokenIdentity,
  log: FastifyBaseLogger
): Promise<void> {
  if (!identity.orgId) return;

  try {
    const [org] = await db
      .select({ id: organizationTable.id })
      .from(organizationTable)
      .where(eq(organizationTable.id, identity.orgId))
      .limit(1);

    if (!org) {
      log.warn(
        { user_id: userId, org_id: identity.orgId },
        'provisioning: token names an organization that does not exist locally',
      );
      return;
    }

    // Scoped to (org, user): a user may belong to more than one org, so
    // checking by user alone would skip the second join.
    const [already] = await db
      .select({ id: memberTable.id })
      .from(memberTable)
      .where(and(eq(memberTable.organizationId, org.id), eq(memberTable.userId, userId)))
      .limit(1);

    if (already) return;

    await db.insert(memberTable).values({
      id: randomUUID(),
      organizationId: org.id,
      userId,
      role: 'member',
      teamId: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.error(
      { err, user_id: userId, org_id: identity.orgId },
      'provisioning: failed to create org membership',
    );
  }
}

/**
 * Move the parked signup fields onto the freshly-created account.
 *
 * Best-effort: these are recoverable through the normal UI (`setUserDomains`,
 * the DOB step), so a Redis outage must not fail a login that has already
 * succeeded.
 *
 * Returns the applied domain (the welcome mail uses it to pick the portal
 * link) and age; each is `null` when none was applied or the lookup failed.
 */
async function applySignupExtras(
  userId: string,
  identity: TokenIdentity,
  log: FastifyBaseLogger
): Promise<{ domain: string | null; age: number | null }> {
  const none = { domain: null, age: null };
  try {
    const extras = await takeSignupExtras({
      email: identity.email,
      phoneNumber: identity.phoneNumber,
    });
    if (!extras) return none;

    const patch: AccountPatch = {};
    if (extras.domain) patch.domains = [extras.domain];
    if (typeof extras.age === 'number') patch.age = extras.age;
    if (Object.keys(patch).length === 0) return none;

    await updateAccount(userId, patch, `account:${userId}`);

    // The signup domain has just landed on the account, so a per-(network, domain)
    // default aggregator can now own them. No-op when they already have an
    // owner or no default is nominated.
    if (extras.domain) {
      await tagUserForDomain(db, userId, extras.domain, `account:${userId}`);
    }
    log.info(
      { user_id: userId, domain: extras.domain ?? null, age: extras.age ?? null },
      'provisioning: applied parked signup details',
    );
    return { domain: extras.domain ?? null, age: patch.age ?? null };
  } catch (err) {
    log.error({ err, user_id: userId }, 'provisioning: could not apply parked signup details');
    return none;
  }
}

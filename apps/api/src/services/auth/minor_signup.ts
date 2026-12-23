/**
 * Minor-led sign-up: a child signs up and gets their own sign-in on their
 * guardian's account (a `child` row in `user_identities`).
 *
 *   1. `startMinorSignup`: checks the request, stores the sign-up and sends
 *      the guardian an OTP. It looks up no contact, so it answers the same
 *      whatever the contacts hold.
 *   2. `confirmGuardian`: verifies that OTP first. Own contact: checks the
 *      child's contact and the guardian account, creates the account when there
 *      is none, makes sure the child has a Keycloak user and writes the pending
 *      link. Shared contact: the OTP proved the contact, so it writes the link;
 *      the guardian checks wait for step 3.
 *   3. `completeMinorSignup` (from the OIDC callback): with the link and a
 *      matching sign-up cookie, re-checks everything under advisory locks and
 *      creates the child row.
 *
 * The guardian is judged on their own account's age. The child's birth year is
 * checked only to say they are a minor, and is never written to an account.
 */
import type { FastifyBaseLogger } from 'fastify';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import z, { normalizeE164Phone } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { uuidv7 } from '@api/db/postgres/uuidv7';
import { redis } from '@api/db/secondary/redis';
import { minorLinkKey } from '@/services/auth/minor_link';
import { peekSignupExtras } from '@/services/auth/signup_extras';
import { apiConfig } from '@/config';
import {
  createAccount,
  findAccountByEmail,
  findAccountById,
  findAccountByPhone,
  findAccountBySubject,
  findChildIdentityByContact,
  findContactIdByValue,
  findIdentitiesBySubject,
  findOrCreateContact,
  insertChildIdentity,
  readContactKeys,
  type AccountRow,
} from '@/services/accounts/account_store';
import { minorSessionsGate } from '@/services/auth/minor_sessions';
import {
  createParticipantKeycloakIdentity,
  deleteRealmUser,
  findRealmUserIds,
  MINOR_SIGNUP_ATTRIBUTE,
  readMinorSignupMark,
} from '@/services/auth/participant_identity';
import {
  loginChannelRefusal,
  normalizeEmail,
  selfSignupRefusal,
  signupRateLimited,
} from '@/services/auth/self_signup';
import { resolveConsentVersion } from '@/services/consent_version';
import type { DbOrTx, Tx } from '@/services/db_types';
import { readGuardianFacts, isEligibleGuardian, recordAdultDeclaration } from '@/services/guardian_eligibility';
import {
  assertVerifyAttemptAllowed,
  GuardianOtpError,
  issueGuardianOtp,
  verifyGuardianOtp,
} from '@/services/guardian_otp';
import { claimSubjectProfiles } from '@/services/items/profile_contacts';
import { isMinor } from '@/services/minor';
import { isMinorBirthYear, lockProfileOwner } from '@/services/minor_profile';
import { countWards } from '@/services/minor_wards';
import { incrWithinWindowAtomic, refundWithinWindow } from '@/utils/rate_window';

/** How long a started sign-up and a pending link live. */
export const MINOR_SIGNUP_TTL_SEC = 15 * 60;

export type MinorContact = { phone: string } | { email: string };

export type MinorSignupCode =
  | 'MINOR_SESSIONS_DISABLED'
  | 'SIGNUP_NOT_AVAILABLE'
  | 'SELF_SIGNUP_DISABLED'
  | 'LOGIN_CHANNEL_DISABLED'
  | 'SIGNUP_RATE_LIMITED'
  | 'NO_IDENTIFIER'
  | 'DOMAIN_NOT_SERVED'
  | 'NOT_A_MINOR'
  | 'CONTACT_HAS_ACCOUNT'
  | 'CHILD_ALREADY_LINKED'
  | 'MINOR_SIGNUP_NOT_FOUND'
  | 'OTP_REQUIRED'
  | 'INVALID_OTP'
  | 'OTP_VERIFY_THROTTLED'
  | 'OTP_RATE_LIMITED'
  | 'OTP_PROVIDER_UNAVAILABLE'
  | 'USER_BANNED'
  | 'GUARDIAN_MUST_BE_ADULT'
  | 'GUARDIAN_ADULT_CONFIRMATION_REQUIRED'
  | 'WARD_LIMIT_REACHED'
  | 'CHILD_NAME_TAKEN'
  | 'MINOR_SIGNUP_IN_PROGRESS'
  | 'SIGNUP_FAILED';

export interface MinorSignupRefusal {
  ok: false;
  code: MinorSignupCode;
  message: string;
}

const refuse = (code: MinorSignupCode, message: string): MinorSignupRefusal => ({ ok: false, code, message });

const MESSAGES = {
  NOT_A_MINOR: 'This sign-up is for children aged 18 or under.',
  CONTACT_HAS_ACCOUNT: 'That phone number or email already has an account. Sign in instead.',
  CHILD_ALREADY_LINKED: 'That phone number or email already belongs to a child on another account.',
  NOT_FOUND: 'This sign-up has expired. Please start again.',
  USER_BANNED: 'This account cannot be used.',
  MUST_BE_ADULT: "A child's sign-up needs a parent or guardian aged over 18.",
  CONFIRM_ADULT: 'Please confirm you are 18 or over and the parent or guardian.',
  WARD_LIMIT: 'This parent or guardian already has the most children allowed.',
  NAME_TAKEN: 'A child with this name already signs in with this phone number or email.',
  FAILED: 'Could not complete sign-up.',
  IN_PROGRESS: 'Another sign-up for this person is in progress. Try again later.',
} as const;

const ContactSchema = z.union([z.object({ phone: z.string() }), z.object({ email: z.string() })]);

const SignupRecordSchema = z.object({
  network: z.string(),
  domain: z.string(),
  minor: ContactSchema,
  minor_name: z.string(),
  minor_birth_year: z.number().int(),
  guardian: ContactSchema,
  shared: z.boolean(),
  /** Own contact only: the guardian's OTP was answered, so a retry needs no new one. */
  guardian_verified: z.boolean(),
  /** Set once this sign-up has counted against its child contact's daily limit. */
  child_counted: z.boolean().optional(),
});
type SignupRecord = z.infer<typeof SignupRecordSchema>;

const PendingLinkSchema = z.object({
  signup_id: z.string(),
  shared: z.boolean(),
  /** Null on a shared contact: the guardian account is found, or created, at the callback. */
  guardian_account_id: z.string().nullable(),
  /** The child's sign-in contact (the guardian's when shared). */
  contact: ContactSchema,
  label: z.string(),
  birth_year: z.number().int(),
  network: z.string(),
  /** Shared contact only: the guardian ticked "I am 18 or over" before signing in. */
  adult_confirmed: z.boolean(),
});
export type PendingMinorLink = z.infer<typeof PendingLinkSchema>;

const signupKey = (id: string) => `msu:${id}`;
const otpScope = (id: string) => `minor-signup:${id}`;

async function readJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
  const raw = await redis.get(key);
  if (raw === null) return null;
  const parsed = schema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : null;
}

/** Normalises a contact; null when the phone is not a valid number. */
function normalizeContact(value: MinorContact): MinorContact | null {
  if ('phone' in value) {
    const phone = normalizeE164Phone(value.phone);
    return phone ? { phone } : null;
  }
  const email = normalizeEmail(value.email);
  return email ? { email } : null;
}

const contactValue = (value: MinorContact): string => ('phone' in value ? value.phone : value.email);

const sameContact = (a: MinorContact, b: MinorContact): boolean =>
  'phone' in a ? 'phone' in b && a.phone === b.phone : 'email' in b && a.email === b.email;

const findAccountByContact = (value: MinorContact, exec: DbOrTx = db): Promise<AccountRow | null> =>
  'phone' in value ? findAccountByPhone(value.phone, exec) : findAccountByEmail(value.email, exec);

const contactFields = (value: MinorContact) => ({
  email: 'email' in value ? value.email : null,
  phone: 'phone' in value ? value.phone : null,
});

export interface StartMinorSignupInput {
  minor: MinorContact;
  minor_name: string;
  minor_birth_year: number;
  guardian: MinorContact;
  network: string;
  domain: string;
  clientIp?: string;
}

export type StartMinorSignupResult =
  | { ok: true; signupId: string; shared: boolean; guardianSentTo: string }
  | MinorSignupRefusal;

/**
 * Step 1. Every refusal here is about the child's side; nothing about the
 * guardian is looked up, so the answer is the same whoever the guardian is.
 */
export async function startMinorSignup(
  input: StartMinorSignupInput,
  log: FastifyBaseLogger,
): Promise<StartMinorSignupResult> {
  const gate = minorSessionsGate();
  if (!gate.ok) return gate;
  const closed = selfSignupRefusal();
  if (closed) return refuse(closed.code === 'SELF_SIGNUP_DISABLED' ? 'SELF_SIGNUP_DISABLED' : 'SIGNUP_NOT_AVAILABLE', closed.message);

  const minor = normalizeContact(input.minor);
  const guardian = normalizeContact(input.guardian);
  if (!minor || !guardian) return refuse('NO_IDENTIFIER', 'Enter a valid phone number or email.');
  for (const value of [minor, guardian]) {
    const fields = contactFields(value);
    const channel = loginChannelRefusal(fields.email, fields.phone);
    if (channel) return refuse('LOGIN_CHANNEL_DISABLED', channel.message);
  }
  if (await signupRateLimited([contactValue(minor), contactValue(guardian)], input.clientIp, log)) {
    return refuse('SIGNUP_RATE_LIMITED', 'Too many sign-up attempts. Please try again later.');
  }
  if (!apiConfig.served_domains.some((b) => b.network === input.network && b.domain === input.domain)) {
    return refuse('DOMAIN_NOT_SERVED', 'That option is not available on this instance.');
  }
  if (!isMinorBirthYear(input.minor_birth_year)) return refuse('NOT_A_MINOR', MESSAGES.NOT_A_MINOR);

  // No contact is looked up here: the answer must be the same whatever the
  // contacts hold. Those checks run after the guardian OTP is proved.
  const shared = sameContact(minor, guardian);

  const signupId = randomBytes(24).toString('base64url');
  const record: SignupRecord = {
    network: input.network,
    domain: input.domain,
    minor,
    minor_name: input.minor_name.trim(),
    minor_birth_year: input.minor_birth_year,
    guardian,
    shared,
    guardian_verified: false,
  };
  await redis.set(signupKey(signupId), JSON.stringify(record), 'EX', MINOR_SIGNUP_TTL_SEC);
  // Shared too: the OTP proves the contact before any link or realm user exists.
  try {
    const { sentTo } = await issueGuardianOtp({
      scope: otpScope(signupId),
      contact: contactValue(guardian),
      contactType: 'phone' in guardian ? 'phone' : 'email',
      scenario: { kind: 'account' },
      log,
    });
    return { ok: true, signupId, shared, guardianSentTo: sentTo };
  } catch (err) {
    const refusal = otpRefusal(err);
    if (refusal) return refusal;
    throw err;
  }
}

function otpRefusal(err: unknown): MinorSignupRefusal | null {
  if (!(err instanceof GuardianOtpError)) return null;
  switch (err.code) {
    case 'RATE_LIMITED':
      return refuse('OTP_RATE_LIMITED', 'Too many OTP requests; try again shortly');
    case 'NO_OTP_PROVIDER':
      return refuse('OTP_PROVIDER_UNAVAILABLE', 'No OTP channel configured for this instance');
    case 'VERIFY_THROTTLED':
      return refuse('OTP_VERIFY_THROTTLED', 'Too many attempts; try again shortly');
  }
  return null;
}

/** What the guardian checks decided: refuse, or go on (and whether to record a declaration). */
type GuardianScreen = MinorSignupRefusal | { ok: true; recordDeclaration: boolean };

/**
 * The guardian checks of steps 2 and 3, on the guardian's own account only.
 * `account` is null when the guardian has no account yet.
 */
async function screenGuardian(
  exec: DbOrTx,
  account: AccountRow | null,
  adultConfirmed: boolean,
  pendingChildContactId: string | null,
  guardianContact: MinorContact | null,
): Promise<GuardianScreen> {
  if (account?.banned) return refuse('USER_BANNED', MESSAGES.USER_BANNED);
  const accountAge = account?.age ?? null;
  if (accountAge !== null && isMinor(accountAge)) {
    return refuse('GUARDIAN_MUST_BE_ADULT', MESSAGES.MUST_BE_ADULT);
  }
  // An age the guardian gave at self-signup, parked until their first login,
  // is their own: a minor's age there is never overridden by a declaration.
  if (guardianContact && accountAge === null) {
    const fields = contactFields(guardianContact);
    const stashed = await peekSignupExtras({ email: fields.email, phoneNumber: fields.phone });
    if (typeof stashed?.age === 'number' && isMinor(stashed.age)) {
      return refuse('GUARDIAN_MUST_BE_ADULT', MESSAGES.MUST_BE_ADULT);
    }
  }
  const eligible = isEligibleGuardian(await readGuardianFacts(account, exec));
  if (!eligible && !adultConfirmed) {
    return refuse('GUARDIAN_ADULT_CONFIRMATION_REQUIRED', MESSAGES.CONFIRM_ADULT);
  }
  if (account) {
    const wards = await countWards(exec, account.id, { pendingChild: { subjectContactId: pendingChildContactId } });
    if (wards > apiConfig.max_wards_per_guardian) return refuse('WARD_LIMIT_REACHED', MESSAGES.WARD_LIMIT);
  }
  return { ok: true, recordDeclaration: !eligible };
}

async function adultDeclarationVersion(network: string): Promise<number | null> {
  return resolveConsentVersion({ network, category: 'adult_declaration', variant: 'u18' });
}

/**
 * The one realm user holding this contact, created with `newId` when there is
 * none. A realm user is reused so a retried sign-up does not trip over the one
 * its first attempt made. Null when the contact is split across realm users or
 * the realm could not be written.
 */
async function ensureRealmUser(
  value: MinorContact,
  newId: () => string,
  log: FastifyBaseLogger,
): Promise<string | null> {
  const fields = contactFields(value);
  const existing = await findRealmUserIds({ email: fields.email, phoneNumber: fields.phone });
  if (existing === null) return null;
  const [only] = existing;
  if (existing.length > 1) {
    log.error({ count: existing.length }, 'minor sign-up: the contact is split across realm users');
    return null;
  }
  if (only !== undefined) return only;
  const id = newId();
  // No name in the realm: the child's name lives encrypted on the identity row.
  const created = await createParticipantKeycloakIdentity({
    userId: id,
    name: '',
    email: fields.email,
    phoneNumber: fields.phone,
    log,
  });
  return created.ok ? id : null;
}

/**
 * The child's realm user, carrying the minor sign-up mark so provisioning never
 * makes it an ordinary account. A realm user this sign-up (or an earlier one)
 * made is reused; any other realm user on the contact is someone's existing
 * sign-in and is left alone.
 */
async function ensureChildRealmUser(
  value: MinorContact,
  log: FastifyBaseLogger,
): Promise<{ ok: true; id: string } | MinorSignupRefusal> {
  const fields = contactFields(value);
  try {
    const existing = await findRealmUserIds({ email: fields.email, phoneNumber: fields.phone });
    if (existing === null) return refuse('SIGNUP_FAILED', MESSAGES.FAILED);
    if (existing.length > 1) {
      log.error({ count: existing.length }, 'minor sign-up: the contact is split across realm users');
      return refuse('SIGNUP_FAILED', MESSAGES.FAILED);
    }
    const [only] = existing;
    if (only !== undefined) {
      return (await readMinorSignupMark(only)) === 'marked'
        ? { ok: true, id: only }
        : refuse('CONTACT_HAS_ACCOUNT', MESSAGES.CONTACT_HAS_ACCOUNT);
    }
    const id = uuidv7();
    // No name in the realm: the child's name lives encrypted on the identity row.
    const created = await createParticipantKeycloakIdentity({
      userId: id,
      name: '',
      email: fields.email,
      phoneNumber: fields.phone,
      attributes: { [MINOR_SIGNUP_ATTRIBUTE]: ['true'] },
      log,
    });
    if (!created.ok) return refuse('SIGNUP_FAILED', MESSAGES.FAILED);
    // A realm whose user profile drops the attribute accepts the write silently.
    if ((await readMinorSignupMark(id)) !== 'marked') {
      log.error('minor sign-up: the realm did not keep the minor sign-up mark; removing the new realm user');
      await deleteRealmUser(id);
      return refuse('SIGNUP_FAILED', MESSAGES.FAILED);
    }
    return { ok: true, id };
  } catch (err) {
    log.error({ err }, "minor sign-up: could not prepare the child's realm user");
    return refuse('SIGNUP_FAILED', MESSAGES.FAILED);
  }
}

export interface ConfirmGuardianInput {
  otp?: string;
  adult_confirmed?: boolean;
}

export type ConfirmGuardianResult = { ok: true; next: 'login'; loginHint: string } | MinorSignupRefusal;

/** Step 2 (and 3, and the first half of 4). */
export async function confirmGuardian(
  signupId: string | undefined,
  input: ConfirmGuardianInput,
  log: FastifyBaseLogger,
): Promise<ConfirmGuardianResult> {
  const gate = minorSessionsGate();
  if (!gate.ok) return gate;
  const record = signupId ? await readJson(signupKey(signupId), SignupRecordSchema) : null;
  if (!signupId || !record) return refuse('MINOR_SIGNUP_NOT_FOUND', MESSAGES.NOT_FOUND);
  const proved = await proveGuardianOtp(signupId, record, input.otp);
  if (proved) return proved;
  return record.shared
    ? linkSharedContact(signupId, record, input.adult_confirmed === true, log)
    : confirmOwnContactGuardian(signupId, record, input, log);
}

/**
 * Verifies the guardian OTP once per sign-up; a verified record needs no new
 * code on a retry. Null when proved, else the refusal.
 */
async function proveGuardianOtp(
  signupId: string,
  record: SignupRecord,
  otp: string | undefined,
): Promise<MinorSignupRefusal | null> {
  if (record.guardian_verified) return null;
  if (!otp) return refuse('OTP_REQUIRED', 'Enter the code sent to the parent or guardian.');
  try {
    await assertVerifyAttemptAllowed(otpScope(signupId));
  } catch (err) {
    const refusal = otpRefusal(err);
    if (refusal) return refusal;
    throw err;
  }
  if (!(await verifyGuardianOtp({ scope: otpScope(signupId), otp }))) {
    return refuse('INVALID_OTP', 'OTP is invalid or expired');
  }
  record.guardian_verified = true;
  await redis.set(signupKey(signupId), JSON.stringify(record), 'KEEPTTL');
  return null;
}

async function linkSharedContact(
  signupId: string,
  record: SignupRecord,
  adultConfirmed: boolean,
  log: FastifyBaseLogger,
): Promise<ConfirmGuardianResult> {
  // The login on this contact signs in as the guardian's account, or as the
  // realm user that becomes it. The guardian checks run at the callback.
  const account = await findAccountByContact(record.guardian);
  const sub = account ? account.id : await ensureRealmUser(record.guardian, uuidv7, log);
  if (!sub) return refuse('SIGNUP_FAILED', MESSAGES.FAILED);
  const busy = await writeCountedLink(signupId, record, sub, {
    signup_id: signupId,
    shared: true,
    guardian_account_id: null,
    contact: record.guardian,
    label: record.minor_name,
    birth_year: record.minor_birth_year,
    network: record.network,
    adult_confirmed: adultConfirmed,
  }, log);
  if (busy) return busy;
  return { ok: true, next: 'login', loginHint: contactValue(record.guardian) };
}

async function confirmOwnContactGuardian(
  signupId: string,
  record: SignupRecord,
  input: ConfirmGuardianInput,
  log: FastifyBaseLogger,
): Promise<ConfirmGuardianResult> {
  // The child's contact: only now, with the guardian contact proved.
  if (await findAccountByContact(record.minor)) return refuse('CONTACT_HAS_ACCOUNT', MESSAGES.CONTACT_HAS_ACCOUNT);
  if (await findChildIdentityByContact(record.minor)) {
    return refuse('CHILD_ALREADY_LINKED', MESSAGES.CHILD_ALREADY_LINKED);
  }

  // A contact a child signs in with is not a guardian's.
  if (await findChildIdentityByContact(record.guardian)) {
    return refuse('GUARDIAN_MUST_BE_ADULT', MESSAGES.MUST_BE_ADULT);
  }
  const [account, childContactId] = await Promise.all([
    findAccountByContact(record.guardian),
    findContactIdByValue(record.minor),
  ]);
  const screen = await screenGuardian(db, account, input.adult_confirmed === true, childContactId, record.guardian);
  if (!screen.ok) return screen;

  const guardianId = await settleGuardianAccount(account, record, screen.recordDeclaration, log);
  if (!guardianId) return refuse('SIGNUP_FAILED', MESSAGES.FAILED);

  const child = await ensureChildRealmUser(record.minor, log);
  if (!child.ok) return child;
  const childSub = child.id;
  // The child's realm user must never be an account's: its `sub` is not one.
  if (await findAccountBySubject(childSub)) return refuse('CONTACT_HAS_ACCOUNT', MESSAGES.CONTACT_HAS_ACCOUNT);

  const busy = await writeCountedLink(signupId, record, childSub, {
    signup_id: signupId,
    shared: false,
    guardian_account_id: guardianId,
    contact: record.minor,
    label: record.minor_name,
    birth_year: record.minor_birth_year,
    network: record.network,
    adult_confirmed: false,
  }, log);
  if (busy) return busy;
  return { ok: true, next: 'login', loginHint: contactValue(record.minor) };
}

/**
 * The guardian account the child joins: the existing one, or a new one on the
 * OTP-verified contact (with its realm user). Records the adult declaration
 * when the checks asked for it. Null when it could not be written.
 */
async function settleGuardianAccount(
  account: AccountRow | null,
  record: SignupRecord,
  recordDeclaration: boolean,
  log: FastifyBaseLogger,
): Promise<string | null> {
  const version = recordDeclaration ? await adultDeclarationVersion(record.network) : null;
  if (recordDeclaration && version === null) {
    log.error({ network: record.network }, 'minor sign-up: consent.json has no u18 adult_declaration document');
    return null;
  }
  const declare = async (exec: DbOrTx, accountId: string) => {
    if (version !== null) await recordAdultDeclaration(exec, { accountId, network: record.network, documentVersion: version });
  };

  if (account) {
    await declare(db, account.id);
    return account.id;
  }

  // The realm user first, then the account with the same id, as self sign-up does.
  const id = await ensureRealmUser(record.guardian, uuidv7, log);
  if (!id) return null;
  const fields = contactFields(record.guardian);
  const created = await db.transaction(async (tx) => {
    const result = await createAccount(
      {
        id,
        accountType: 'participant',
        subject: id,
        name: null,
        email: fields.email,
        emailVerified: fields.email !== null,
        phone: fields.phone,
        phoneVerified: fields.phone !== null,
        actor: `account:${id}`,
        account: { role: 'user' },
      },
      tx,
    );
    if (result.ok) await declare(tx, id);
    return result;
  });
  if (!created.ok) {
    log.error({ code: created.code }, 'minor sign-up: could not create the guardian account');
    return null;
  }
  return id;
}

/** Pending links one guardian contact may write for one child contact per day (R1). */
const CHILD_SIGNUPS_PER_DAY = 3;
const CHILD_SIGNUP_WINDOW_SEC = 24 * 60 * 60;

/**
 * Writes the pending link and counts it, once per sign-up, against the
 * (guardian contact, child contact) pair. A pending link holds the child's
 * login for 15 minutes, so without a cap one guardian could restart sign-ups
 * and keep a contact that has no account locked out. Keyed on the pair, and
 * counted only for a link actually written, so another adult's sign-ups
 * naming the child never use up the real guardian's. Like the other sign-up
 * limits it fails open: a Redis outage must not block a sign-up.
 */
async function writeCountedLink(
  signupId: string,
  record: SignupRecord,
  sub: string,
  link: PendingMinorLink,
  log: FastifyBaseLogger,
): Promise<MinorSignupRefusal | null> {
  if (record.child_counted) return writeLink(sub, link);
  const key = `msu-child:${contactValue(record.guardian)}:${contactValue(record.minor)}`;
  let count: number | null = null;
  try {
    count = await incrWithinWindowAtomic(key, CHILD_SIGNUP_WINDOW_SEC);
  } catch (err) {
    log.error({ err }, 'minor sign-up: child contact limit check failed; allowing the request');
  }
  if (count !== null && count > CHILD_SIGNUPS_PER_DAY) {
    await uncount(key, log);
    return refuse('SIGNUP_RATE_LIMITED', 'Too many sign-up attempts. Please try again later.');
  }
  const busy = await writeLink(sub, link);
  if (busy) {
    if (count !== null) await uncount(key, log);
    return busy;
  }
  if (count !== null) {
    record.child_counted = true;
    await redis.set(signupKey(signupId), JSON.stringify(record), 'KEEPTTL');
  }
  return null;
}

/** Takes back a count for a link that was not written. */
async function uncount(key: string, log: FastifyBaseLogger): Promise<void> {
  try {
    await refundWithinWindow(key);
  } catch (err) {
    log.error({ err }, 'minor sign-up: could not take back a child contact count');
  }
}

/**
 * Writes the pending link for a login. Another sign-up's live link on the same
 * login is kept and this one refused; the same sign-up may write it again.
 */
async function writeLink(sub: string, link: PendingMinorLink): Promise<MinorSignupRefusal | null> {
  const key = minorLinkKey(sub);
  const value = JSON.stringify(link);
  if ((await redis.set(key, value, 'EX', MINOR_SIGNUP_TTL_SEC, 'NX')) === 'OK') return null;
  const current = await readJson(key, PendingLinkSchema);
  if (current && current.signup_id !== link.signup_id) {
    return refuse('MINOR_SIGNUP_IN_PROGRESS', MESSAGES.IN_PROGRESS);
  }
  await redis.set(key, value, 'EX', MINOR_SIGNUP_TTL_SEC);
  return null;
}

export type CompleteMinorSignupResult =
  | { kind: 'none' }
  | { kind: 'bound'; identityId: string }
  | { kind: 'refused'; refusal: MinorSignupRefusal };

class Refused extends Error {
  constructor(readonly refusal: MinorSignupRefusal) {
    super(refusal.code);
  }
}

/**
 * Step 3: the login came back. Creates the child row when a pending link for
 * this `sub` exists and the browser holds the same sign-up's cookie; anything
 * else creates nothing (`none`) and the login goes on as usual.
 */
export async function completeMinorSignup(args: {
  sub: string;
  signupId: string | undefined;
  log: FastifyBaseLogger;
}): Promise<CompleteMinorSignupResult> {
  const link = await readJson(minorLinkKey(args.sub), PendingLinkSchema);
  if (!link) return { kind: 'none' };
  if (!args.signupId || args.signupId !== link.signup_id) {
    args.log.warn('minor sign-up: pending link without the matching sign-up cookie; nothing created');
    return { kind: 'none' };
  }
  const gate = minorSessionsGate();
  if (!gate.ok) return { kind: 'refused', refusal: gate };

  let identityId: string;
  try {
    identityId = await db.transaction((tx) => createChildRow(tx, args.sub, link, args.log));
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    // A refusal here is final for this sign-up: free the login for a fresh start.
    await clearPending(args.sub, link.signup_id);
    return { kind: 'refused', refusal: err.refusal };
  }
  await clearPending(args.sub, link.signup_id);
  return { kind: 'bound', identityId };
}

async function clearPending(sub: string, signupId: string): Promise<void> {
  await Promise.all([redis.del(minorLinkKey(sub)), redis.del(signupKey(signupId))]);
}

async function lockSubject(tx: Tx, sub: string): Promise<void> {
  const lockKey = `minor-subject:${sub}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
}

async function createChildRow(tx: Tx, sub: string, link: PendingMinorLink, log: FastifyBaseLogger): Promise<string> {
  await lockSubject(tx, sub);
  const guardian = link.shared ? await sharedGuardian(tx, sub, link) : await ownContactGuardian(tx, sub, link);
  await lockProfileOwner(tx, guardian.account.id);

  const subjectContactId = link.shared
    ? (await readContactKeys(guardian.account.id, tx))?.contactId
    : await findOrCreateContact(tx, link.contact, `account:${guardian.account.id}`);
  if (!subjectContactId) throw new Refused(refuse('SIGNUP_FAILED', MESSAGES.FAILED));

  // Own contact: the guardian's stash was checked at the guardian step, before the account existed.
  const screen = await screenGuardian(
    tx,
    guardian.account,
    link.adult_confirmed,
    subjectContactId,
    link.shared ? link.contact : null,
  );
  if (!screen.ok) throw new Refused(screen);
  if (screen.recordDeclaration) {
    // Only a shared contact gets here: the own-contact step recorded it already.
    const version = await adultDeclarationVersion(link.network);
    if (version === null) {
      log.error({ network: link.network }, 'minor sign-up: consent.json has no u18 adult_declaration document');
      throw new Refused(refuse('SIGNUP_FAILED', MESSAGES.FAILED));
    }
    await recordAdultDeclaration(tx, { accountId: guardian.account.id, network: link.network, documentVersion: version });
  }

  const inserted = await insertChildIdentity(tx, {
    subject: sub,
    userId: guardian.account.id,
    subjectContactId,
    label: link.label,
    actor: `account:${guardian.account.id}`,
  });
  if (!inserted.ok) throw new Refused(refuse('CHILD_NAME_TAKEN', MESSAGES.NAME_TAKEN));
  // On a shared contact the guardian's profiles cannot say which sibling they
  // are about, so none is claimed; the guardian assigns them.
  if (!link.shared) {
    await claimSubjectProfiles(tx, { guardianId: guardian.account.id, contactId: subjectContactId, identityId: inserted.row.id });
  }
  return inserted.row.id;
}

/** The guardian on a shared contact: the login's own account, created now when there is none. */
async function sharedGuardian(tx: Tx, sub: string, link: PendingMinorLink): Promise<{ account: AccountRow }> {
  const existing = await findAccountBySubject(sub, tx);
  if (existing) return { account: existing };
  // No account yet: a login that is already a child's sign-in, or a contact a
  // child signs in with, must not become a guardian account.
  const [rows, childOnContact] = await Promise.all([
    findIdentitiesBySubject(sub, tx),
    findChildIdentityByContact(link.contact, tx),
  ]);
  if (rows.some((row) => row.role === 'child') || childOnContact) {
    throw new Refused(refuse('GUARDIAN_MUST_BE_ADULT', MESSAGES.MUST_BE_ADULT));
  }
  const fields = contactFields(link.contact);
  const created = await createAccount(
    {
      id: sub,
      accountType: 'participant',
      subject: sub,
      name: null,
      email: fields.email,
      // The Keycloak OTP that brought this login here proved the contact.
      emailVerified: fields.email !== null,
      phone: fields.phone,
      phoneVerified: fields.phone !== null,
      actor: `account:${sub}`,
      account: { role: 'user' },
    },
    tx,
  );
  const account = created.ok ? await findAccountById(sub, tx) : null;
  if (!account) throw new Refused(refuse('SIGNUP_FAILED', MESSAGES.FAILED));
  return { account };
}

/** The guardian of an own-contact sign-up, with the own-contact rules re-checked. */
async function ownContactGuardian(tx: Tx, sub: string, link: PendingMinorLink): Promise<{ account: AccountRow }> {
  if ((await findIdentitiesBySubject(sub, tx)).length > 0) {
    throw new Refused(refuse('CHILD_ALREADY_LINKED', MESSAGES.CHILD_ALREADY_LINKED));
  }
  if (await findAccountByContact(link.contact, tx)) {
    throw new Refused(refuse('CONTACT_HAS_ACCOUNT', MESSAGES.CONTACT_HAS_ACCOUNT));
  }
  const account = link.guardian_account_id ? await findAccountById(link.guardian_account_id, tx) : null;
  if (!account) throw new Refused(refuse('SIGNUP_FAILED', MESSAGES.FAILED));
  return { account };
}

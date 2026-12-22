import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const YEAR = new Date().getUTCFullYear();

const store = new Map<string, string>();
const ttls = vi.hoisted(() => new Map<string, number>());
vi.mock('@/utils/rate_window', () => ({
  incrWithinWindowAtomic: vi.fn(async (key: string, windowSec: number) => {
    const next = Number(store.get(key) ?? '0') + 1;
    store.set(key, String(next));
    if (!ttls.has(key)) ttls.set(key, windowSec);
    return next;
  }),
  refundWithinWindow: vi.fn(async (key: string) => {
    store.set(key, String(Math.max(0, Number(store.get(key) ?? '0') - 1)));
  }),
}));
vi.mock('@api/db/secondary/redis', () => ({
  redis: {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ...opts: unknown[]) => {
      if (opts.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    incr: vi.fn(async (key: string) => {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    }),
    decr: vi.fn(async (key: string) => {
      const next = Number(store.get(key) ?? '0') - 1;
      store.set(key, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
  },
}));

const apiConfig = {
  minor_sessions_enabled: true,
  max_wards_per_guardian: 2,
  served_domains: [{ network: 'blue_dot', domain: 'student' }],
};
vi.mock('@/config', () => ({ apiConfig }));

const tx = { execute: vi.fn(async () => undefined) };
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) },
}));

const accounts = vi.hoisted(() => ({
  createAccount: vi.fn(),
  findAccountByEmail: vi.fn(),
  findAccountById: vi.fn(),
  findAccountByPhone: vi.fn(),
  findAccountBySubject: vi.fn(),
  findChildIdentityByContact: vi.fn(),
  findContactIdByValue: vi.fn(),
  findIdentitiesBySubject: vi.fn(),
  findOrCreateContact: vi.fn(),
  insertChildIdentity: vi.fn(),
  readContactKeys: vi.fn(),
  updateAccount: vi.fn(),
}));
vi.mock('@/services/accounts/account_store', () => accounts);

vi.mock('@/services/auth/self_signup', () => ({
  selfSignupRefusal: () => null,
  loginChannelRefusal: () => null,
  signupRateLimited: async () => false,
  normalizeEmail: (v: string) => v.trim().toLowerCase() || null,
}));

const realm = vi.hoisted(() => ({
  findRealmUserIds: vi.fn(),
  createParticipantKeycloakIdentity: vi.fn(),
  readMinorSignupMark: vi.fn(),
  deleteRealmUser: vi.fn(),
  MINOR_SIGNUP_ATTRIBUTE: 'signals_minor_signup',
}));
vi.mock('@/services/auth/participant_identity', () => realm);

vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: vi.fn(async () => 3) }));

const eligibility = vi.hoisted(() => ({
  declared: new Set<string>(),
  recordAdultDeclaration: vi.fn(),
}));
vi.mock('@/services/guardian_eligibility', async () => {
  const actual = await vi.importActual<typeof import('@/services/guardian_eligibility')>('@/services/guardian_eligibility');
  return {
    isEligibleGuardian: actual.isEligibleGuardian,
    readGuardianFacts: async (account: { id: string; age: number | null; createdBy: string } | null) =>
      account && { age: account.age, createdBy: account.createdBy, hasAdultDeclaration: eligibility.declared.has(account.id) },
    recordAdultDeclaration: eligibility.recordAdultDeclaration,
  };
});

const otp = vi.hoisted(() => ({
  issueGuardianOtp: vi.fn(),
  verifyGuardianOtp: vi.fn(),
  assertVerifyAttemptAllowed: vi.fn(),
}));
vi.mock('@/services/guardian_otp', () => {
  class GuardianOtpError extends Error {
    constructor(public code: 'RATE_LIMITED' | 'NO_OTP_PROVIDER' | 'VERIFY_THROTTLED') {
      super(code);
    }
  }
  return { ...otp, GuardianOtpError };
});

vi.mock('@/services/items/profile_contacts', () => ({ claimSubjectProfiles: vi.fn(async () => 0) }));
const wards = vi.hoisted(() => ({ countWards: vi.fn(async (..._a: unknown[]) => 0) }));
vi.mock('@/services/minor_wards', () => wards);
vi.mock('@/services/minor_profile', async () => {
  const actual = await vi.importActual<typeof import('@/services/minor_profile')>('@/services/minor_profile');
  return { isMinorBirthYear: actual.isMinorBirthYear, lockProfileOwner: vi.fn(async () => undefined) };
});

const { GuardianOtpError } = await import('@/services/guardian_otp');
const extras = vi.hoisted(() => ({ peekSignupExtras: vi.fn(async (..._a: unknown[]): Promise<unknown> => null) }));
vi.mock('@/services/auth/signup_extras', () => extras);

const { startMinorSignup, confirmGuardian, completeMinorSignup } = await import('../minor_signup.js');

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;

const CHILD_PHONE = '+919800000001';
const GUARDIAN_PHONE = '+919800000002';

const account = (id: string, age: number | null, extra: Record<string, unknown> = {}) => ({
  id,
  age,
  banned: false,
  createdBy: `account:${id}`,
  ...extra,
});

const startInput = (overrides: Record<string, unknown> = {}) => ({
  minor: { phone: CHILD_PHONE },
  minor_name: 'Asha',
  minor_birth_year: YEAR - 15,
  guardian: { phone: GUARDIAN_PHONE },
  network: 'blue_dot',
  domain: 'student',
  ...overrides,
});

/** Accounts by phone for the run. */
const byPhone = new Map<string, ReturnType<typeof account>>();

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  ttls.clear();
  byPhone.clear();
  eligibility.declared.clear();
  apiConfig.minor_sessions_enabled = true;
  accounts.findAccountByPhone.mockImplementation(async (phone: string) => byPhone.get(phone) ?? null);
  accounts.findAccountByEmail.mockResolvedValue(null);
  accounts.findAccountBySubject.mockResolvedValue(null);
  accounts.findChildIdentityByContact.mockResolvedValue(null);
  accounts.findContactIdByValue.mockResolvedValue(null);
  accounts.findIdentitiesBySubject.mockResolvedValue([]);
  accounts.createAccount.mockResolvedValue({ ok: true, id: 'x' });
  accounts.insertChildIdentity.mockResolvedValue({ ok: true, row: { id: 'child-row' } });
  accounts.readContactKeys.mockResolvedValue({ contactId: 'c-guardian' });
  accounts.findOrCreateContact.mockResolvedValue('c-child');
  realm.findRealmUserIds.mockResolvedValue([]);
  realm.createParticipantKeycloakIdentity.mockResolvedValue({ ok: true, created: true });
  realm.readMinorSignupMark.mockResolvedValue('marked');
  realm.deleteRealmUser.mockResolvedValue(undefined);
  otp.issueGuardianOtp.mockResolvedValue({ sentTo: '+91******02' });
  otp.verifyGuardianOtp.mockResolvedValue(true);
  otp.assertVerifyAttemptAllowed.mockResolvedValue(undefined);
  wards.countWards.mockResolvedValue(1);
});

async function started(overrides: Record<string, unknown> = {}) {
  const result = await startMinorSignup(startInput(overrides), log);
  if (!result.ok) throw new Error(`start refused: ${result.code}`);
  return result;
}

const pendingLinks = () => [...store.keys()].filter((k) => k.startsWith('minorlink:'));

describe('startMinorSignup', () => {
  it('answers the same whatever the child contact holds, and reads no account', async () => {
    const plain = await started();
    byPhone.set(CHILD_PHONE, account('a-child', 15));
    const withAccount = await started();
    accounts.findChildIdentityByContact.mockResolvedValue({ id: 'row', role: 'child' });
    const linked = await started();

    const shape = ({ signupId: _id, ...rest }: typeof plain) => rest;
    expect(shape(withAccount)).toEqual(shape(plain));
    expect(shape(linked)).toEqual(shape(plain));
    expect(otp.issueGuardianOtp).toHaveBeenCalledTimes(3);
    expect(accounts.findAccountByPhone).not.toHaveBeenCalled();
    expect(accounts.findChildIdentityByContact).not.toHaveBeenCalled();
  });

  it('refuses age 19 with NOT_A_MINOR', async () => {
    expect(await startMinorSignup(startInput({ minor_birth_year: YEAR - 19 }), log)).toMatchObject({
      ok: false,
      code: 'NOT_A_MINOR',
    });
  });

  it('start response is identical for new, adult and minor guardians', async () => {
    const answers = [];
    for (const guardian of [null, account('g-adult', 40), account('g-minor', 16)]) {
      byPhone.clear();
      if (guardian) byPhone.set(GUARDIAN_PHONE, guardian);
      const { signupId: _id, ...answer } = await started();
      answers.push(answer);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(answers[0]).toEqual({ ok: true, shared: false, guardianSentTo: '+91******02' });
    expect(accounts.findAccountByPhone).not.toHaveBeenCalled();
  });

  it('shared contact: the guardian OTP proves the contact before any link', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g1', 40));
    const result = await started({ minor: { phone: GUARDIAN_PHONE } });
    expect(result).toEqual({ ok: true, signupId: result.signupId, shared: true, guardianSentTo: '+91******02' });
    expect(otp.issueGuardianOtp).toHaveBeenCalledWith(expect.objectContaining({ contact: GUARDIAN_PHONE }));

    expect(await confirmGuardian(result.signupId, { otp: '123456' }, log)).toEqual({
      ok: true,
      next: 'login',
      loginHint: GUARDIAN_PHONE,
    });
    expect(pendingLinks()).toEqual(['minorlink:g1']);
  });

  it('shared contact: confirm without a proved OTP writes no link and creates no realm user', async () => {
    const result = await started({ minor: { phone: GUARDIAN_PHONE } });

    expect(await confirmGuardian(result.signupId, { adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'OTP_REQUIRED',
    });
    otp.verifyGuardianOtp.mockResolvedValue(false);
    expect(await confirmGuardian(result.signupId, { otp: '000000', adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'INVALID_OTP',
    });
    expect(pendingLinks()).toEqual([]);
    expect(realm.findRealmUserIds).not.toHaveBeenCalled();
    expect(realm.createParticipantKeycloakIdentity).not.toHaveBeenCalled();
  });

  it('refuses while MINOR_SESSIONS_ENABLED is off', async () => {
    apiConfig.minor_sessions_enabled = false;
    expect(await startMinorSignup(startInput(), log)).toMatchObject({ ok: false, code: 'MINOR_SESSIONS_DISABLED' });
    expect(store.size).toBe(0);
  });
});

describe('sign-ups naming one child contact (R1)', () => {
  it('takes a count back through refundWithinWindow, never a raw DECR', async () => {
    const { redis } = await import('@api/db/secondary/redis');
    const { refundWithinWindow } = await import('@/utils/rate_window');
    for (let i = 0; i < 3; i += 1) {
      const { signupId } = await started();
      expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
    }
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'SIGNUP_RATE_LIMITED',
    });
    expect(refundWithinWindow).toHaveBeenCalled();
    expect(redis.decr).not.toHaveBeenCalled();
  });

  it('counts with the 24 h window set in the same step, so the counter always has a TTL', async () => {
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
    const counters = [...store.keys()].filter((k) => k.startsWith('msu-child:'));
    expect(counters).toHaveLength(1);
    expect(ttls.get(counters[0] ?? '')).toBe(24 * 60 * 60);
  });

  it('allows three proven sign-ups for one child contact a day, then refuses with the rate-limit code', async () => {
    for (let i = 0; i < 3; i++) {
      const { signupId } = await started();
      expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
      for (const key of pendingLinks()) store.delete(key);
    }
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'SIGNUP_RATE_LIMITED',
    });
    expect(pendingLinks()).toEqual([]);
  });

  it("another adult's sign-ups naming the child do not use up the real guardian's", async () => {
    const OTHER_PHONE = '+919800000003';
    for (let i = 0; i < 3; i++) {
      const { signupId } = await started({ guardian: { phone: OTHER_PHONE } });
      expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
      for (const key of pendingLinks()) store.delete(key);
    }
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
  });

  it('does not count a sign-up that is refused before its link is written', async () => {
    realm.findRealmUserIds.mockResolvedValue(['kc-child']);
    const { signupId: live } = await started();
    expect(await confirmGuardian(live, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
    for (let i = 0; i < 3; i++) {
      const { signupId } = await started();
      expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
        code: 'MINOR_SIGNUP_IN_PROGRESS',
      });
    }
    for (const key of pendingLinks()) store.delete(key);
    for (let i = 0; i < 2; i++) {
      const { signupId } = await started();
      expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
      for (const key of pendingLinks()) store.delete(key);
    }
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
      code: 'SIGNUP_RATE_LIMITED',
    });
  });

  it('counts a sign-up once, however often its guardian step is retried', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-unknown', null));
    const { signupId } = await started();
    for (let i = 0; i < 4; i++) {
      expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({
        code: 'GUARDIAN_ADULT_CONFIRMATION_REQUIRED',
      });
    }
    expect(await confirmGuardian(signupId, { adult_confirmed: true }, log)).toMatchObject({ ok: true });
  });

  it('counts by the normalised child contact, on the shared path too', async () => {
    const shared = { minor: { email: ' Kid@Example.com ' }, guardian: { email: 'kid@example.com' } };
    for (let i = 0; i < 3; i++) {
      const { signupId } = await started(shared);
      expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
      for (const key of pendingLinks()) store.delete(key);
    }
    const { signupId } = await started({ ...shared, minor: { email: 'KID@example.com' } });
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'SIGNUP_RATE_LIMITED',
    });
  });
});

describe('confirmGuardian (own contact)', () => {
  it('wrong OTP is refused and throttled', async () => {
    const { signupId } = await started();
    otp.verifyGuardianOtp.mockResolvedValue(false);
    expect(await confirmGuardian(signupId, { otp: '000000' }, log)).toMatchObject({ ok: false, code: 'INVALID_OTP' });

    otp.assertVerifyAttemptAllowed.mockRejectedValue(new GuardianOtpError('VERIFY_THROTTLED'));
    expect(await confirmGuardian(signupId, { otp: '000000' }, log)).toMatchObject({
      ok: false,
      code: 'OTP_VERIFY_THROTTLED',
    });
    expect(pendingLinks()).toEqual([]);
  });

  it("guardian whose own account age is 16 is GUARDIAN_MUST_BE_ADULT", async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-minor', 16));
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'GUARDIAN_MUST_BE_ADULT',
    });
    expect(pendingLinks()).toEqual([]);
  });

  it('known adult guardian is not asked to confirm', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    realm.findRealmUserIds.mockResolvedValue(['kc-child']);
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toEqual({
      ok: true,
      next: 'login',
      loginHint: CHILD_PHONE,
    });
    expect(eligibility.recordAdultDeclaration).not.toHaveBeenCalled();
    expect(JSON.parse(store.get('minorlink:kc-child') ?? '{}')).toMatchObject({
      shared: false,
      guardian_account_id: 'g-adult',
      label: 'Asha',
      contact: { phone: CHILD_PHONE },
    });
  });

  it('unknown-age guardian without confirmation creates nothing', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-unknown', null));
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'GUARDIAN_ADULT_CONFIRMATION_REQUIRED',
    });
    expect(accounts.createAccount).not.toHaveBeenCalled();
    expect(eligibility.recordAdultDeclaration).not.toHaveBeenCalled();
    expect(realm.createParticipantKeycloakIdentity).not.toHaveBeenCalled();
    expect(pendingLinks()).toEqual([]);

    // The record is guardian-verified, so the retry needs no new OTP.
    otp.verifyGuardianOtp.mockClear();
    expect(await confirmGuardian(signupId, { adult_confirmed: true }, log)).toMatchObject({ ok: true });
    expect(otp.verifyGuardianOtp).not.toHaveBeenCalled();
  });

  it('a new and an unknown-age guardian get the same answer', async () => {
    const answers = [];
    for (const guardian of [null, account('g-unknown', null)]) {
      byPhone.clear();
      if (guardian) byPhone.set(GUARDIAN_PHONE, guardian);
      const { signupId } = await started();
      answers.push(await confirmGuardian(signupId, { otp: '123456' }, log));
    }
    expect(answers[1]).toEqual(answers[0]);
  });

  it('confirmation records an adult_declaration user consent', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-unknown', null));
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
    expect(eligibility.recordAdultDeclaration).toHaveBeenCalledWith(expect.anything(), {
      accountId: 'g-unknown',
      network: 'blue_dot',
      documentVersion: 3,
    });
  });

  it('new guardian contact creates account and owner row', async () => {
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });

    expect(accounts.createAccount).toHaveBeenCalledTimes(1);
    const [newAccount] = accounts.createAccount.mock.calls[0] ?? [];
    expect(newAccount).toMatchObject({
      accountType: 'participant',
      phone: GUARDIAN_PHONE,
      phoneVerified: true,
      name: null,
    });
    // createAccount writes the owner identity row with `subject` = the account id.
    expect(newAccount.subject).toBe(newAccount.id);
    expect(newAccount.actor).toBe(`account:${newAccount.id}`);
    // The guardian's realm user carries the account id, so it signs in as the account.
    expect(realm.createParticipantKeycloakIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ userId: newAccount.id, phoneNumber: GUARDIAN_PHONE }),
    );
    expect(eligibility.recordAdultDeclaration).toHaveBeenCalledWith(expect.anything(), {
      accountId: newAccount.id,
      network: 'blue_dot',
      documentVersion: 3,
    });
    // No age is written for the guardian, and the child's age goes nowhere.
    expect(newAccount.account).toEqual({ role: 'user' });
  });

  it('WARD_LIMIT_REACHED at the cap', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    accounts.findContactIdByValue.mockResolvedValue('c-child');
    wards.countWards.mockResolvedValue(3);
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'WARD_LIMIT_REACHED',
    });
    expect(wards.countWards).toHaveBeenCalledWith(expect.anything(), 'g-adult', {
      pendingChild: { subjectContactId: 'c-child' },
    });
  });

  it("creates the child's realm user with the minor sign-up mark", async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({ ok: true });

    expect(realm.createParticipantKeycloakIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ phoneNumber: CHILD_PHONE, attributes: { signals_minor_signup: ['true'] } }),
    );
    const [childCall] = realm.createParticipantKeycloakIdentity.mock.calls;
    expect(pendingLinks()).toEqual([`minorlink:${childCall?.[0].userId}`]);
  });

  it('a realm that drops the mark fails the sign-up and removes the new realm user', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    realm.readMinorSignupMark.mockResolvedValue('unmarked');
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({ ok: false, code: 'SIGNUP_FAILED' });

    const [childCall] = realm.createParticipantKeycloakIdentity.mock.calls;
    expect(realm.deleteRealmUser).toHaveBeenCalledWith(childCall?.[0].userId);
    expect(pendingLinks()).toEqual([]);
  });

  it("an existing unmarked realm user on the child's contact is not taken over", async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    realm.findRealmUserIds.mockResolvedValue(['kc-someone']);
    realm.readMinorSignupMark.mockResolvedValue('unmarked');
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'CONTACT_HAS_ACCOUNT',
    });
    expect(pendingLinks()).toEqual([]);
    expect(realm.createParticipantKeycloakIdentity).not.toHaveBeenCalled();
  });

  it('restarting reuses the marked realm user of an earlier sign-up', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    realm.findRealmUserIds.mockResolvedValue(['kc-child']);
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({ ok: true });
    expect(realm.createParticipantKeycloakIdentity).not.toHaveBeenCalled();
    expect(pendingLinks()).toEqual(['minorlink:kc-child']);
  });

  it('refuses a child realm user that is an account', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    realm.findRealmUserIds.mockResolvedValue(['kc-child']);
    accounts.findAccountBySubject.mockResolvedValue(account('kc-child', 30));
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'CONTACT_HAS_ACCOUNT',
    });
  });

  it('refuses a guardian contact that a child signs in with', async () => {
    const { signupId } = await started();
    accounts.findChildIdentityByContact.mockImplementation(async (value: { phone?: string }) =>
      value.phone === GUARDIAN_PHONE ? { id: 'row', role: 'child' } : null,
    );
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'GUARDIAN_MUST_BE_ADULT',
    });
  });

  it('a child contact with an account is CONTACT_HAS_ACCOUNT, only after the OTP', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    byPhone.set(CHILD_PHONE, account('a-child', 15));
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, {}, log)).toMatchObject({ ok: false, code: 'OTP_REQUIRED' });
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'CONTACT_HAS_ACCOUNT',
    });
    expect(pendingLinks()).toEqual([]);
    expect(realm.createParticipantKeycloakIdentity).not.toHaveBeenCalled();
  });

  it('own-phone child already linked is CHILD_ALREADY_LINKED, only after the OTP', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    accounts.findChildIdentityByContact.mockImplementation(async (value: { phone?: string }) =>
      value.phone === CHILD_PHONE ? { id: 'row', role: 'child' } : null,
    );
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'CHILD_ALREADY_LINKED',
    });
    expect(pendingLinks()).toEqual([]);
  });

  it('a minor age the guardian stashed at self-signup refuses, even with the adult confirmation', async () => {
    extras.peekSignupExtras.mockResolvedValueOnce({ age: 16 });
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({
      ok: false,
      code: 'GUARDIAN_MUST_BE_ADULT',
    });
    expect(extras.peekSignupExtras).toHaveBeenCalledWith({ email: null, phoneNumber: GUARDIAN_PHONE });
    expect(accounts.createAccount).not.toHaveBeenCalled();
    expect(eligibility.recordAdultDeclaration).not.toHaveBeenCalled();
    expect(pendingLinks()).toEqual([]);
  });

  it('an adult age stashed at self-signup does not refuse', async () => {
    extras.peekSignupExtras.mockResolvedValueOnce({ age: 30 });
    const { signupId } = await started();
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: true }, log)).toMatchObject({ ok: true });
  });

  it('a second sign-up for the same child refuses while the first is pending; the first may retry', async () => {
    byPhone.set(GUARDIAN_PHONE, account('g-adult', 40));
    realm.findRealmUserIds.mockResolvedValue(['kc-child']);
    const first = await started();
    const second = await started();
    expect(await confirmGuardian(first.signupId, { otp: '123456' }, log)).toMatchObject({ ok: true });
    const firstLink = store.get('minorlink:kc-child');

    expect(await confirmGuardian(second.signupId, { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'MINOR_SIGNUP_IN_PROGRESS',
    });
    expect(store.get('minorlink:kc-child')).toBe(firstLink);

    expect(await confirmGuardian(first.signupId, {}, log)).toMatchObject({ ok: true });
  });

  it('an unknown sign-up is MINOR_SIGNUP_NOT_FOUND', async () => {
    expect(await confirmGuardian('nope', { otp: '123456' }, log)).toMatchObject({
      ok: false,
      code: 'MINOR_SIGNUP_NOT_FOUND',
    });
    expect(await confirmGuardian(undefined, {}, log)).toMatchObject({ ok: false, code: 'MINOR_SIGNUP_NOT_FOUND' });
  });
});

describe('completeMinorSignup (shared contact)', () => {
  async function sharedLink(guardian: ReturnType<typeof account> | null, adultConfirmed: boolean) {
    if (guardian) byPhone.set(GUARDIAN_PHONE, guardian);
    realm.findRealmUserIds.mockResolvedValue(['kc-guardian']);
    const { signupId } = await started({ minor: { phone: GUARDIAN_PHONE }, minor_birth_year: YEAR - 15 });
    expect(await confirmGuardian(signupId, { otp: '123456', adult_confirmed: adultConfirmed }, log)).toMatchObject({ ok: true });
    return { signupId, sub: guardian ? guardian.id : 'kc-guardian' };
  }

  it("shared contact: child age 15 does not refuse an adult guardian and leaves users.age unchanged", async () => {
    const guardian = account('g-adult', 40);
    const { signupId, sub } = await sharedLink(guardian, false);
    accounts.findAccountBySubject.mockResolvedValue(guardian);

    expect(await completeMinorSignup({ sub, signupId, log })).toEqual({ kind: 'bound', identityId: 'child-row' });
    expect(accounts.insertChildIdentity).toHaveBeenCalledWith(tx, {
      subject: 'g-adult',
      userId: 'g-adult',
      subjectContactId: 'c-guardian',
      label: 'Asha',
      actor: 'account:g-adult',
    });
    expect(accounts.updateAccount).not.toHaveBeenCalled();
    expect(accounts.createAccount).not.toHaveBeenCalled();
    expect(eligibility.recordAdultDeclaration).not.toHaveBeenCalled();
    expect(pendingLinks()).toEqual([]);
  });

  it("shared contact: unknown-age guardian is asked to confirm; the child's age is not used", async () => {
    const guardian = account('g-unknown', null);
    const { signupId, sub } = await sharedLink(guardian, false);
    accounts.findAccountBySubject.mockResolvedValue(guardian);

    expect(await completeMinorSignup({ sub, signupId, log })).toMatchObject({
      kind: 'refused',
      refusal: { code: 'GUARDIAN_ADULT_CONFIRMATION_REQUIRED' },
    });
    expect(accounts.insertChildIdentity).not.toHaveBeenCalled();
  });

  it('shared contact: a confirmed unknown-age guardian gets a declaration and the child row', async () => {
    const guardian = account('g-unknown', null);
    const { signupId, sub } = await sharedLink(guardian, true);
    accounts.findAccountBySubject.mockResolvedValue(guardian);

    expect(await completeMinorSignup({ sub, signupId, log })).toEqual({ kind: 'bound', identityId: 'child-row' });
    expect(eligibility.recordAdultDeclaration).toHaveBeenCalledWith(tx, {
      accountId: 'g-unknown',
      network: 'blue_dot',
      documentVersion: 3,
    });
  });

  it('shared contact: a new guardian is created at the callback, with the realm user id', async () => {
    const { signupId, sub } = await sharedLink(null, true);
    accounts.findAccountById.mockResolvedValue(account('kc-guardian', null));

    expect(await completeMinorSignup({ sub, signupId, log })).toEqual({ kind: 'bound', identityId: 'child-row' });
    expect(accounts.createAccount).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'kc-guardian', subject: 'kc-guardian', phone: GUARDIAN_PHONE, phoneVerified: true }),
      tx,
    );
  });

  it('shared contact: a linked own-contact child cannot become a guardian with their own phone', async () => {
    const childRow = {
      id: 'child-own',
      userId: 'g-real',
      role: 'child' as const,
      subjectContactId: 'c-child',
      provider: 'keycloak',
      subject: 'kc-guardian',
    };
    const { signupId, sub } = await sharedLink(null, true);
    accounts.findIdentitiesBySubject.mockResolvedValue([childRow]);
    accounts.findChildIdentityByContact.mockResolvedValue(childRow);

    expect(await completeMinorSignup({ sub, signupId, log })).toMatchObject({
      kind: 'refused',
      refusal: { code: 'GUARDIAN_MUST_BE_ADULT' },
    });
    expect(accounts.createAccount).not.toHaveBeenCalled();
    expect(accounts.insertChildIdentity).not.toHaveBeenCalled();
    expect(eligibility.recordAdultDeclaration).not.toHaveBeenCalled();
  });

  it('shared contact: a contact a child signs in with cannot become a guardian, whatever the login', async () => {
    const { signupId, sub } = await sharedLink(null, true);
    accounts.findChildIdentityByContact.mockResolvedValue({ id: 'child-own', userId: 'g-real', role: 'child' });

    expect(await completeMinorSignup({ sub, signupId, log })).toMatchObject({
      kind: 'refused',
      refusal: { code: 'GUARDIAN_MUST_BE_ADULT' },
    });
    expect(accounts.createAccount).not.toHaveBeenCalled();
    expect(accounts.insertChildIdentity).not.toHaveBeenCalled();
  });

  it('shared contact: a minor age stashed at self-signup refuses at the callback, creating nothing', async () => {
    const { signupId, sub } = await sharedLink(null, true);
    extras.peekSignupExtras.mockResolvedValueOnce({ age: 15 });

    expect(await completeMinorSignup({ sub, signupId, log })).toMatchObject({
      kind: 'refused',
      refusal: { code: 'GUARDIAN_MUST_BE_ADULT' },
    });
    expect(accounts.insertChildIdentity).not.toHaveBeenCalled();
    expect(eligibility.recordAdultDeclaration).not.toHaveBeenCalled();
  });

  it('a refusal at the callback clears the pending link and the sign-up', async () => {
    const guardian = account('g-minor', 16);
    const { signupId, sub } = await sharedLink(guardian, true);
    accounts.findAccountBySubject.mockResolvedValue(guardian);
    expect(store.has(`minorlink:${sub}`)).toBe(true);

    expect(await completeMinorSignup({ sub, signupId, log })).toMatchObject({ kind: 'refused' });
    expect(pendingLinks()).toEqual([]);
    expect([...store.keys()].filter((k) => k.startsWith('msu:'))).toEqual([]);
  });

  it('a known-minor guardian is refused at the callback', async () => {
    const guardian = account('g-minor', 16);
    const { signupId, sub } = await sharedLink(guardian, true);
    accounts.findAccountBySubject.mockResolvedValue(guardian);
    expect(await completeMinorSignup({ sub, signupId, log })).toMatchObject({
      kind: 'refused',
      refusal: { code: 'GUARDIAN_MUST_BE_ADULT' },
    });
  });

  it('without the matching cookie nothing is created', async () => {
    const guardian = account('g-adult', 40);
    const { sub } = await sharedLink(guardian, false);
    expect(await completeMinorSignup({ sub, signupId: undefined, log })).toEqual({ kind: 'none' });
    expect(await completeMinorSignup({ sub, signupId: 'other', log })).toEqual({ kind: 'none' });
    expect(accounts.insertChildIdentity).not.toHaveBeenCalled();
  });
});

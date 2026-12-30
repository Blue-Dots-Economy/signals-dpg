import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

/**
 * Unit coverage for first sign-in and token sync: the self-signup gate, the
 * channel gate, guardian materialization, member/org-join, and above all that
 * the account's primary key and sign-in subject are always the Keycloak `sub`.
 *
 * The account tables are reached only through the account store, which is
 * mocked here; its own behaviour is covered by its integration test. The real
 * `insertLocalUser` runs on top of the mocked store. `organization` / `member`
 * are still read with Drizzle, so a small fake db serves those.
 */

// ── account store fake ─────────────────────────────────────────────────────
const store = vi.hoisted(() => ({
  findAccountBySubject: vi.fn(),
  findAccountById: vi.fn(),
  findAccountByEmail: vi.fn(),
  findAccountByPhone: vi.fn(),
  readContact: vi.fn(),
  createAccount: vi.fn(),
  updateContact: vi.fn(),
  updateAccount: vi.fn(),
}));
vi.mock('@/services/accounts/account_store', () => store);

// ── organization / member fake ─────────────────────────────────────────────
const dbState = {
  selects: new Map<unknown, unknown[][]>(),
  inserted: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  selectError: null as unknown,
  insertError: null as unknown,
};

function queueSelect(table: unknown, rows: unknown[]): void {
  const queue = dbState.selects.get(table) ?? [];
  queue.push(rows);
  dbState.selects.set(table, queue);
}

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (dbState.selectError) throw dbState.selectError;
            return dbState.selects.get(table)?.shift() ?? [];
          },
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>) => {
        if (dbState.insertError) throw dbState.insertError;
        dbState.inserted.push({ table, values });
      },
    }),
  },
}));

// ── config fake ────────────────────────────────────────────────────────────
const mockAuthConfig = {
  allow_self_signup: true,
  login_channels: ['phone', 'email'] as Array<'phone' | 'email'>,
};

const mockApiConfig = { minor_sessions_enabled: true };
vi.mock('@/config', () => ({ authConfig: mockAuthConfig, apiConfig: mockApiConfig }));


// Mocked at the module seam: the real one reaches for notification-service
// credentials this suite has no business knowing about.
const sendWelcomeNotifications = vi.fn(async () => {});
vi.mock('@/notifications/welcome', () => ({ sendWelcomeNotifications }));

const tagUserForDomain = vi.fn(async () => {});
vi.mock('@/services/aggregator/default_aggregator', () => ({ tagUserForDomain }));

// Signup extras parked by the Keycloak self-signup path.
const takeSignupExtras = vi.fn<() => Promise<{ domain?: string; age?: number } | null>>();
vi.mock('@/services/auth/signup_extras', () => ({
  takeSignupExtras: (...a: unknown[]) => takeSignupExtras(...(a as [])),
}));

const hasPendingMinorLink = vi.fn(async (_sub: string) => false);
vi.mock('@/services/auth/minor_link', () => ({ hasPendingMinorLink: (sub: string) => hasPendingMinorLink(sub) }));
const readMinorSignupMark = vi.fn(async (_sub: string): Promise<string> => 'unmarked');
vi.mock('@/services/auth/participant_identity', () => ({
  readMinorSignupMark: (sub: string) => readMinorSignupMark(sub),
}));

const { provisionUserFromClaims, checkSharedAccount } = await import('../provisioning.js');
const { organization: organizationTable, member: memberTable } = await import(
  '@api/db/postgres/schema/auth'
);

const SUB = '11111111-2222-3333-4444-555555555555';

const makeLog = () =>
  ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }) as unknown as FastifyBaseLogger;

function claims(overrides: Record<string, unknown> = {}) {
  return {
    sub: SUB,
    iss: 'http://kc/realms/bluedots',
    aud: ['account'],
    azp: 'signals-ui',
    exp: 9999999999,
    email: 'asha@example.org',
    email_verified: true,
    ...overrides,
  } as Parameters<typeof provisionUserFromClaims>[0];
}

/** An account row as the store returns it. */
function account(overrides: Record<string, unknown> = {}) {
  return {
    id: SUB,
    accountType: 'participant',
    nameEnc: 'enc',
    contactId: 'c1',
    age: null,
    domains: null,
    role: 'user',
    banned: false,
    banReason: null,
    banExpires: null,
    tags: {},
    onboardedByOrgId: null,
    onboardedByCoordinatorId: null,
    onboardedByDefault: false,
    onboardedVia: null,
    onboardedSourceId: null,
    onboardedAt: null,
    ...overrides,
  };
}

/** Decrypted contact details as the store returns them. */
function contactOf(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Asha',
    email: 'asha@example.org',
    phone: null,
    emailVerified: true,
    phoneVerified: false,
    ...overrides,
  };
}

/** A returning person: the subject resolves to an account with these details. */
function returning(acc: Record<string, unknown> = {}, details: Record<string, unknown> = {}) {
  store.findAccountBySubject.mockResolvedValue(account(acc));
  store.readContact.mockResolvedValue(contactOf(details));
}

const createdWith = () => store.createAccount.mock.calls[0]?.[0];
const memberInserts = () => dbState.inserted.filter((i) => i.table === memberTable);

beforeEach(() => {
  for (const fn of Object.values(store)) fn.mockReset();
  store.findAccountBySubject.mockResolvedValue(null);
  store.findAccountById.mockResolvedValue(null);
  store.findAccountByEmail.mockResolvedValue(null);
  store.findAccountByPhone.mockResolvedValue(null);
  store.readContact.mockResolvedValue(null);
  store.createAccount.mockImplementation(async (input: { id: string }) => ({ ok: true, id: input.id }));
  store.updateContact.mockResolvedValue({ ok: true });
  store.updateAccount.mockResolvedValue(undefined);

  dbState.selects.clear();
  dbState.inserted = [];
  dbState.selectError = null;
  dbState.insertError = null;
  mockAuthConfig.allow_self_signup = true;
  mockAuthConfig.login_channels = ['phone', 'email'];
  sendWelcomeNotifications.mockClear();
  sendWelcomeNotifications.mockImplementation(async () => {});
  tagUserForDomain.mockClear();
  takeSignupExtras.mockReset().mockResolvedValue(null);
});

// ───────────────────────────────────────────────────────────────────────────

describe('first sign-in — creating the account', () => {
  it('first sign-in creates an account whose id is the token sub', async () => {
    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(true);
    expect(result.user).toEqual({ id: SUB, email: 'asha@example.org', name: 'user', role: 'user' });

    // If this ever stops being `sub`, every items.created_by / *_owner column
    // silently stops matching the identity that owns it.
    const input = createdWith();
    expect(input.id).toBe(SUB);
    expect(input.subject).toBe(SUB);
    expect(input.accountType).toBe('participant');
    expect(input.email).toBe('asha@example.org');
    expect(input.emailVerified).toBe(true);
    expect(input.actor).toBe(`account:${SUB}`);
  });

  it('carries the verified flags and defaults across from the token', async () => {
    await provisionUserFromClaims(
      claims({
        email: undefined,
        email_verified: false,
        phone_number: '+911234567890',
        phone_number_verified: true,
        name: 'Asha Rao',
      }),
      makeLog()
    );

    const input = createdWith();
    expect(input.phone).toBe('+911234567890');
    expect(input.phoneVerified).toBe(true);
    expect(input.name).toBe('Asha Rao');
    expect(input.account.role).toBe('user');
    // Age is captured post-login or by guardian materialization, never guessed.
    expect(input.account.age).toBeUndefined();
  });

  it('accepts phone_number_verified as the string Keycloak attributes produce', async () => {
    await provisionUserFromClaims(
      claims({ phone_number: '+911234567890', phone_number_verified: 'true' }),
      makeLog()
    );

    expect(createdWith().phoneVerified).toBe(true);
  });

  it('lower-cases and trims the email claim', async () => {
    await provisionUserFromClaims(claims({ email: '  Asha@Example.ORG ' }), makeLog());

    expect(createdWith().email).toBe('asha@example.org');
  });

  it('builds a name from given_name/family_name when there is no name claim', async () => {
    await provisionUserFromClaims(claims({ given_name: 'Asha', family_name: 'Rao' }), makeLog());

    expect(createdWith().name).toBe('Asha Rao');
  });

  it("falls back to 'user' when the token carries no name at all", async () => {
    await provisionUserFromClaims(claims(), makeLog());

    expect(createdWith().name).toBe('user');
  });

  it("a phone claim without '+' does not block sign-in", async () => {
    const result = await provisionUserFromClaims(
      claims({ email: undefined, phone_number: '9876543210', phone_number_verified: true }),
      makeLog()
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(true);
    // Looked up in E.164, so the clash check finds nothing rather than
    // refusing the sign-in.
    expect(store.findAccountByPhone).toHaveBeenCalledWith('+919876543210');
    expect(createdWith().phone).toBe('+919876543210');
  });

  it('refuses a token whose only identifier is a phone that cannot be one, as NO_IDENTIFIER', async () => {
    store.createAccount.mockResolvedValue({
      ok: false,
      code: 'CONTACT_REQUIRED',
      message: 'A participant needs a phone or an email.',
    });
    const log = makeLog();

    const result = await provisionUserFromClaims(
      claims({ email: undefined, phone_number: '12' }),
      log
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NO_IDENTIFIER');
    expect(store.findAccountByPhone).not.toHaveBeenCalled();
    expect(createdWith().phone).toBeNull();
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('12"');
  });
});

describe('a pending minor sign-up', () => {
  it('creates no account for a login that a minor sign-up is waiting on', async () => {
    mockAuthConfig.allow_self_signup = true;
    hasPendingMinorLink.mockResolvedValueOnce(true);

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result).toMatchObject({ ok: false, code: 'MINOR_SIGNUP_PENDING' });
    expect(hasPendingMinorLink).toHaveBeenCalledWith(SUB);
    expect(store.createAccount).not.toHaveBeenCalled();
  });
});

describe("a minor sign-up's realm user", () => {
  it('is refused as an expired sign-up when no link binds it, and gets no account', async () => {
    mockAuthConfig.allow_self_signup = true;
    readMinorSignupMark.mockResolvedValueOnce('marked');

    const result = await provisionUserFromClaims(claims(), makeLog());

    // The way out is the ordinary sign-up, which clears the stale mark.
    expect(result).toMatchObject({
      ok: false,
      code: 'MINOR_SIGNUP_EXPIRED',
      message: 'This sign-up has expired. Sign up again to continue.',
    });
    expect(readMinorSignupMark).toHaveBeenCalledWith(SUB);
    expect(store.createAccount).not.toHaveBeenCalled();
  });

  it('fails closed when the mark cannot be read', async () => {
    mockAuthConfig.allow_self_signup = true;
    readMinorSignupMark.mockRejectedValueOnce(new Error('keycloak down'));

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result).toMatchObject({ ok: false, code: 'PROVISIONING_FAILED' });
    expect(store.createAccount).not.toHaveBeenCalled();
  });
});

describe('self-signup gate (R2) — the gate must not reopen at the Keycloak layer', () => {
  it('gated self-signup refuses a sub with no identity', async () => {
    mockAuthConfig.allow_self_signup = false;

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SELF_SIGNUP_DISABLED');
    expect(store.findAccountBySubject).toHaveBeenCalledWith(SUB);
    // Nothing written — the whole point.
    expect(store.createAccount).not.toHaveBeenCalled();
  });

  it('still logs in an admin-onboarded participant when gated', async () => {
    mockAuthConfig.allow_self_signup = false;
    returning();

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(false);
    expect(result.user.id).toBe(SUB);
  });

  it('creates the account when SELF_SIGNUP_MODE=allowed', async () => {
    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
    expect(store.createAccount).toHaveBeenCalledTimes(1);
  });
});

describe('channel gate (LOGIN_CHANNELS)', () => {
  it('rejects a phone-only user on an email-only instance', async () => {
    mockAuthConfig.login_channels = ['email'];

    const result = await provisionUserFromClaims(
      claims({ email: undefined, phone_number: '+911234567890' }),
      makeLog()
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LOGIN_CHANNEL_DISABLED');
    expect(store.createAccount).not.toHaveBeenCalled();
  });

  it('rejects an email-only user on a phone-only instance', async () => {
    mockAuthConfig.login_channels = ['phone'];

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LOGIN_CHANNEL_DISABLED');
  });

  it('allows a user who has any identifier on an enabled channel', async () => {
    mockAuthConfig.login_channels = ['email'];

    const result = await provisionUserFromClaims(
      claims({ phone_number: '+911234567890' }),
      makeLog()
    );

    expect(result.ok).toBe(true);
  });

  it('rejects a token carrying no identifier at all', async () => {
    const result = await provisionUserFromClaims(claims({ email: undefined }), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NO_IDENTIFIER');
  });

  it('runs the channel gate before touching the database', async () => {
    mockAuthConfig.login_channels = ['phone'];

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LOGIN_CHANNEL_DISABLED');
    expect(store.findAccountBySubject).not.toHaveBeenCalled();
  });
});

describe('bans (R8)', () => {
  it('refuses a banned user and surfaces the reason', async () => {
    returning({ banned: true, banReason: 'Spam' });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('USER_BANNED');
    expect(result.message).toBe('Spam');
  });

  it('falls back to a generic message when no ban reason is recorded', async () => {
    returning({ banned: true, banReason: null });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('suspended');
  });
});

describe('token sync — Keycloak is authoritative for identity claims', () => {
  it('a returning sub is found through user_identities', async () => {
    returning({}, { name: 'Asha' });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(store.findAccountBySubject).toHaveBeenCalledWith(SUB);
    expect(store.createAccount).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      created: false,
      user: { id: SUB, email: 'asha@example.org', name: 'Asha', role: 'user' },
    });
  });

  it('is a no-op when nothing changed', async () => {
    returning();

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
    expect(store.updateContact).not.toHaveBeenCalled();
  });

  it('does not rewrite an email stored in another case', async () => {
    // Email lookup is case-blind, so this is the same address.
    returning({}, { email: 'Asha@Example.org' });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
    expect(store.updateContact).not.toHaveBeenCalled();
  });

  it('token sync updates the contact email and verified flag', async () => {
    returning({}, { email: 'old@example.org', emailVerified: false });

    const result = await provisionUserFromClaims(
      claims({ email: 'asha.rao@example.org', email_verified: true }),
      makeLog()
    );

    expect(store.updateContact).toHaveBeenCalledWith(
      SUB,
      { email: 'asha.rao@example.org', emailVerified: true },
      `account:${SUB}`
    );
    expect(result.ok && result.user.email).toBe('asha.rao@example.org');
  });

  it('propagates a changed phone and a newly-verified phone, in E.164', async () => {
    returning({}, { phone: '+911234567890', phoneVerified: false });

    await provisionUserFromClaims(
      claims({ phone_number: '9876543210', phone_number_verified: true }),
      makeLog()
    );

    expect(store.updateContact).toHaveBeenCalledWith(
      SUB,
      { phone: '+919876543210', phoneVerified: true },
      `account:${SUB}`
    );
  });

  it('does not rewrite a stored phone that only differs in format from the claim', async () => {
    returning({}, { phone: '+919876543210', phoneVerified: true });

    await provisionUserFromClaims(claims({ phone_number: '98765 43210' }), makeLog());

    expect(store.updateContact).not.toHaveBeenCalled();
  });

  it('ignores a phone claim that cannot be a phone, and still signs in', async () => {
    returning({}, { phone: '+919876543210', phoneVerified: false });

    const result = await provisionUserFromClaims(
      claims({ phone_number: 'not-a-phone', phone_number_verified: true }),
      makeLog()
    );

    expect(result.ok).toBe(true);
    // Neither the phone nor its verified flag: the flag would vouch for a
    // stored number the token never named.
    expect(store.updateContact).not.toHaveBeenCalled();
  });

  it('never touches account-owned columns', async () => {
    // Domains, age, onboarding attribution and tags stay local; a token sync
    // that reached them would erase onboarding attribution and ops markers.
    returning({}, { email: 'old@example.org' });

    await provisionUserFromClaims(claims(), makeLog());

    expect(store.updateAccount).not.toHaveBeenCalled();
    const [, patch] = store.updateContact.mock.calls[0];
    // Changing the email clears its verified time in the store, so the
    // token's verified flag goes with it.
    expect(Object.keys(patch).sort()).toEqual(['email', 'emailVerified']);
  });

  it('does not stomp a real local name with Keycloak’s placeholder', async () => {
    returning({}, { name: 'Asha Rao' });

    await provisionUserFromClaims(claims({ name: undefined }), makeLog());

    expect(store.updateContact).not.toHaveBeenCalled();
  });

  it('fills in a placeholder name once the token carries a real one', async () => {
    returning({}, { name: 'user' });

    await provisionUserFromClaims(claims({ name: 'Asha Rao' }), makeLog());

    expect(store.updateContact.mock.calls[0][1]).toEqual({ name: 'Asha Rao' });
  });

  it('fills in a missing name once the token carries a real one', async () => {
    returning({}, { name: null });

    const result = await provisionUserFromClaims(claims({ name: 'Asha Rao' }), makeLog());

    expect(store.updateContact.mock.calls[0][1]).toEqual({ name: 'Asha Rao' });
    expect(result.ok && result.user.name).toBe('Asha Rao');
  });

  it('reports an account with no stored name as an empty name', async () => {
    returning({}, { name: null });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok && result.user.name).toBe('');
  });

  it('does not sync role from the token — that would demote existing admins', async () => {
    returning({ role: 'admin' });

    const result = await provisionUserFromClaims(
      claims({ realm_access: { roles: ['signals_participant'] } }),
      makeLog()
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.role).toBe('admin');
    expect(store.updateContact).not.toHaveBeenCalled();
    expect(store.updateAccount).not.toHaveBeenCalled();
  });
});

describe('identity conflicts — never merge, never rekey', () => {
  it('refuses when another account already holds the token’s email', async () => {
    store.findAccountByEmail.mockResolvedValue(account({ id: 'a-different-account-id' }));

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('IDENTITY_CONFLICT');
    expect(store.createAccount).not.toHaveBeenCalled();
  });

  it('refuses when another account already holds the token’s phone', async () => {
    store.findAccountByPhone.mockResolvedValue(account({ id: 'a-different-account-id' }));

    const result = await provisionUserFromClaims(
      claims({ email: undefined, phone_number: '+911234567890' }),
      makeLog()
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('IDENTITY_CONFLICT');
  });

  it('does not count the caller’s own account as a clash', async () => {
    store.findAccountByEmail.mockResolvedValue(account());

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
    expect(store.createAccount).toHaveBeenCalledTimes(1);
  });

  it('reports a conflict on token sync as IDENTITY_CONFLICT, not a 500', async () => {
    returning({}, { email: 'old@example.org' });
    store.updateContact.mockResolvedValue({
      ok: false,
      code: 'IDENTITY_CONFLICT',
      message: 'taken',
    });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('IDENTITY_CONFLICT');
  });

  it('reports a conflict from the create as IDENTITY_CONFLICT', async () => {
    store.createAccount.mockResolvedValue({ ok: false, code: 'IDENTITY_CONFLICT', message: 'taken' });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('IDENTITY_CONFLICT');
  });

  it('recovers from a concurrent first sign-in by re-reading the winner', async () => {
    store.findAccountBySubject.mockResolvedValueOnce(null).mockResolvedValueOnce(account());
    store.createAccount.mockResolvedValue({ ok: false, code: 'IDENTITY_CONFLICT', message: 'taken' });
    store.readContact.mockResolvedValue(contactOf());

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result).toEqual({
      ok: true,
      created: false,
      user: { id: SUB, email: 'asha@example.org', name: 'Asha', role: 'user' },
    });
    expect(sendWelcomeNotifications).not.toHaveBeenCalled();
  });
});

describe('minor accounts (#1095)', () => {
  it('refuses an account whose stored age is a minor with MINOR_ACCOUNT', async () => {
    returning({ age: 15 });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('MINOR_ACCOUNT');
  });

  it('treats age 18 as a minor and 19 as an adult', async () => {
    returning({ age: 18 });
    expect((await provisionUserFromClaims(claims(), makeLog())).ok).toBe(false);

    returning({ age: 19 });
    expect((await provisionUserFromClaims(claims(), makeLog())).ok).toBe(true);
  });

  it('lets an account with no stored age sign in', async () => {
    returning({ age: null });

    expect((await provisionUserFromClaims(claims(), makeLog())).ok).toBe(true);
  });

  it('refuses a new account whose signup age is a minor, without a welcome', async () => {
    takeSignupExtras.mockResolvedValueOnce({ age: 14 });

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('MINOR_ACCOUNT');
    expect(sendWelcomeNotifications).not.toHaveBeenCalled();
  });
});

describe('child identity rows', () => {
  const GUARDIAN = '99999999-8888-7777-6666-555555555555';
  const childRow = {
    id: '0190aaaa-0000-7000-8000-000000000001',
    userId: GUARDIAN,
    role: 'child' as const,
    subjectContactId: 'c1',
  };

  /** The child's own token names their phone; the guardian account holds the stored details. */
  function guardianAccount(acc: Record<string, unknown> = {}) {
    store.findAccountById.mockResolvedValue(account({ id: GUARDIAN, ...acc }));
    store.readContact.mockResolvedValue(contactOf({ name: 'Meera', email: 'meera@example.org' }));
  }

  const childClaims = () =>
    claims({ email: 'kid@example.org', email_verified: true, phone_number: '+919876543210', phone_number_verified: true });

  it('a child row resolves to the guardian account with subject_scope', async () => {
    guardianAccount();

    const result = await provisionUserFromClaims(childClaims(), makeLog(), childRow);

    expect(store.findAccountById).toHaveBeenCalledWith(GUARDIAN);
    expect(store.findAccountBySubject).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      created: false,
      user: { id: GUARDIAN, email: 'meera@example.org', name: 'Meera', role: null },
    });
  });

  it('a child session of a guardian with admin rights carries no role', async () => {
    guardianAccount({ role: 'admin' });

    const result = await provisionUserFromClaims(childClaims(), makeLog(), childRow);

    expect(result.ok && result.user.role).toBeNull();
  });

  it("a child login never writes the token's contact onto the guardian account", async () => {
    guardianAccount();

    await provisionUserFromClaims(childClaims(), makeLog(), childRow);

    expect(store.updateContact).not.toHaveBeenCalled();
    expect(store.createAccount).not.toHaveBeenCalled();
    expect(memberInserts()).toEqual([]);
    expect(takeSignupExtras).not.toHaveBeenCalled();
  });

  it("a child login is not refused on the guardian account's age", async () => {
    guardianAccount({ age: 15 });

    expect((await provisionUserFromClaims(childClaims(), makeLog(), childRow)).ok).toBe(true);
  });

  it('a child login on a banned guardian account is refused', async () => {
    guardianAccount({ banned: true, banReason: 'Spam' });

    const result = await provisionUserFromClaims(childClaims(), makeLog(), childRow);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('USER_BANNED');
  });

  it('with MINOR_SESSIONS_ENABLED off, a child login is refused and the guardian login is not', async () => {
    guardianAccount();
    mockApiConfig.minor_sessions_enabled = false;
    try {
      const child = await provisionUserFromClaims(childClaims(), makeLog(), childRow);
      expect(child).toMatchObject({ ok: false, code: 'MINOR_SESSIONS_DISABLED' });
      expect(store.findAccountById).not.toHaveBeenCalled();

      returning();
      expect((await provisionUserFromClaims(claims(), makeLog())).ok).toBe(true);
    } finally {
      mockApiConfig.minor_sessions_enabled = true;
    }
  });

  it('a child row whose guardian account is gone fails closed', async () => {
    store.findAccountById.mockResolvedValue(null);

    const result = await provisionUserFromClaims(childClaims(), makeLog(), childRow);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PROVISIONING_FAILED');
  });

  it('stored-age refusal on an owner row kept: a minor owner row is refused MINOR_ACCOUNT', async () => {
    returning({ age: 15 });

    const result = await provisionUserFromClaims(claims(), makeLog(), {
      id: '0190aaaa-0000-7000-8000-000000000002',
      userId: SUB,
      role: 'owner',
      subjectContactId: null,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('MINOR_ACCOUNT');
  });
});

describe('checkSharedAccount (a sign-in waiting for a choice)', () => {
  const SHARED = '99999999-8888-7777-6666-555555555555';

  it('passes for a usable account, writing nothing', async () => {
    store.findAccountById.mockResolvedValue(account({ id: SHARED }));

    expect(await checkSharedAccount(claims(), makeLog(), SHARED)).toEqual({ ok: true });
    expect(store.updateContact).not.toHaveBeenCalled();
    expect(store.createAccount).not.toHaveBeenCalled();
    expect(memberInserts()).toEqual([]);
  });

  it('refuses a banned account', async () => {
    store.findAccountById.mockResolvedValue(account({ id: SHARED, banned: true, banReason: 'Spam' }));

    expect(await checkSharedAccount(claims(), makeLog(), SHARED)).toMatchObject({ ok: false, code: 'USER_BANNED' });
  });

  it('refuses a disabled login channel', async () => {
    mockAuthConfig.login_channels = ['phone'];
    store.findAccountById.mockResolvedValue(account({ id: SHARED }));

    expect(await checkSharedAccount(claims(), makeLog(), SHARED)).toMatchObject({
      ok: false,
      code: 'LOGIN_CHANNEL_DISABLED',
    });
  });

  it('fails closed when the account is gone', async () => {
    store.findAccountById.mockResolvedValue(null);

    expect(await checkSharedAccount(claims(), makeLog(), SHARED)).toMatchObject({
      ok: false,
      code: 'PROVISIONING_FAILED',
    });
  });
});

describe('welcome notifications', () => {
  it('sends the welcome for a genuinely-new user, addressed by both identifiers', async () => {
    await provisionUserFromClaims(claims({ phone_number: '+911234567890' }), makeLog());

    expect(sendWelcomeNotifications).toHaveBeenCalledTimes(1);
    const [recipient] = sendWelcomeNotifications.mock.calls[0] as unknown as [
      { userId: string; name: string; email: string | null; phoneNumber: string | null },
    ];
    expect(recipient.userId).toBe(SUB);
    expect(recipient.email).toBe('asha@example.org');
    expect(recipient.phoneNumber).toBe('+911234567890');
    expect(recipient.name).toBeTruthy();
  });

  it('does not re-send for a returning user', async () => {
    returning();

    await provisionUserFromClaims(claims(), makeLog());

    expect(sendWelcomeNotifications).not.toHaveBeenCalled();
  });

  it('never blocks the login when it throws', async () => {
    sendWelcomeNotifications.mockRejectedValueOnce(new Error('notify down'));

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
  });
});

describe('org membership', () => {
  it('creates the member row when the token names an org', async () => {
    queueSelect(organizationTable, [{ id: 'org_1' }]);
    queueSelect(memberTable, []);

    await provisionUserFromClaims(claims({ signals_acting_orgs: 'org_1' }), makeLog());

    const [insert] = memberInserts();
    expect(insert.values.organizationId).toBe('org_1');
    expect(insert.values.userId).toBe(SUB);
    expect(insert.values.role).toBe('member');
  });

  it('is idempotent — no duplicate member row on a later login', async () => {
    returning();
    queueSelect(organizationTable, [{ id: 'org_1' }]);
    queueSelect(memberTable, [{ id: 'member_1' }]);

    await provisionUserFromClaims(claims({ signals_acting_orgs: 'org_1' }), makeLog());

    expect(memberInserts()).toHaveLength(0);
  });

  it('skips silently when the token names no org', async () => {
    returning();

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(true);
    expect(memberInserts()).toHaveLength(0);
  });

  it('warns but still logs the user in when the org is unknown locally', async () => {
    returning();
    queueSelect(organizationTable, []);
    const log = makeLog();

    const result = await provisionUserFromClaims(claims({ signals_acting_orgs: 'org_missing' }), log);

    expect(result.ok).toBe(true);
    expect(log.warn).toHaveBeenCalled();
    expect(memberInserts()).toHaveLength(0);
  });

  it('never fails the login when the member insert blows up', async () => {
    returning();
    queueSelect(organizationTable, [{ id: 'org_1' }]);
    queueSelect(memberTable, []);
    dbState.insertError = new Error('member insert exploded');
    const log = makeLog();

    const result = await provisionUserFromClaims(claims({ signals_acting_orgs: 'org_1' }), log);

    expect(result.ok).toBe(true);
    expect(log.error).toHaveBeenCalled();
  });

  // Only a single concrete org is membership. A wildcard (`*`) is the platform
  // service grant ("may act for any org"); a multi-org grant is an
  // authorisation grant, not a statement of membership; an empty grant names
  // nothing.
  it.each([
    { kind: 'a wildcard grant', grant: '*' },
    { kind: 'a multi-org grant', grant: 'org_1,org_2' },
    { kind: 'an empty grant', grant: '' },
  ])('ignores $kind ($grant) rather than treating it as membership', async ({ grant }) => {
    returning();

    const result = await provisionUserFromClaims(claims({ signals_acting_orgs: grant }), makeLog());

    expect(result.ok).toBe(true);
    expect(memberInserts()).toHaveLength(0);
  });

  it('accepts a single concrete org, which for a human IS their org', async () => {
    returning();
    queueSelect(organizationTable, [{ id: 'org_1' }]);
    queueSelect(memberTable, []);

    await provisionUserFromClaims(claims({ signals_acting_orgs: ' org_1 ' }), makeLog());

    const [insert] = memberInserts();
    expect(insert.values.organizationId).toBe('org_1');
  });
});

describe('database failures', () => {
  it('reports a failed account read as PROVISIONING_FAILED', async () => {
    store.findAccountBySubject.mockRejectedValue(new Error('connection reset'));
    const log = makeLog();

    const result = await provisionUserFromClaims(claims(), log);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PROVISIONING_FAILED');
    expect(log.error).toHaveBeenCalled();
  });

  it('reports a failed identifier pre-check as PROVISIONING_FAILED', async () => {
    store.findAccountByEmail.mockRejectedValue(new Error('connection reset'));

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PROVISIONING_FAILED');
  });

  it('reports a failed create as PROVISIONING_FAILED', async () => {
    store.createAccount.mockRejectedValue(new Error('disk full'));

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PROVISIONING_FAILED');
  });

  it('reports a failed token sync as PROVISIONING_FAILED', async () => {
    returning({}, { email: 'old@example.org' });
    store.updateContact.mockRejectedValue(new Error('connection reset'));

    const result = await provisionUserFromClaims(claims(), makeLog());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PROVISIONING_FAILED');
  });
});

describe('parked signup details (Keycloak self-signup)', () => {
  it('applies the domain and age onto the new account', async () => {
    takeSignupExtras.mockResolvedValue({ domain: 'seeker', age: 20 });

    await provisionUserFromClaims(claims(), makeLog());

    expect(store.updateAccount).toHaveBeenCalledWith(
      SUB,
      { domains: ['seeker'], age: 20 },
      `account:${SUB}`
    );
    expect(tagUserForDomain).toHaveBeenCalledWith(expect.anything(), SUB, 'seeker', `account:${SUB}`);
  });

  it('is a no-op for a user with nothing parked (migrated / admin-onboarded)', async () => {
    await provisionUserFromClaims(claims(), makeLog());

    expect(store.updateAccount).not.toHaveBeenCalled();
  });

  it('never fails the login when the stash read blows up', async () => {
    takeSignupExtras.mockRejectedValue(new Error('redis down'));
    const log = makeLog();

    const result = await provisionUserFromClaims(claims(), log);

    expect(result.ok).toBe(true);
    expect(log.error).toHaveBeenCalled();
  });

  it('ignores a non-numeric stashed age rather than writing garbage', async () => {
    takeSignupExtras.mockResolvedValue({ age: 'not-a-number' as unknown as number });

    await provisionUserFromClaims(claims(), makeLog());

    expect(store.updateAccount).not.toHaveBeenCalled();
  });
});

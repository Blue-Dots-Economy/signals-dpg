/**
 * Minor-led sign-up, the callback step (`completeMinorSignup`), against
 * Postgres and Redis: the pending link plus the sign-up cookie create the
 * child row; the claim, the shared-contact rules and the ward cap. Also the
 * ordinary sign-up taking over a realm user left by an expired sign-up.
 *
 *   MINOR_SESSIONS_ENABLED=true SELF_SIGNUP_MODE=allowed pnpm --filter api test:integration src/services/auth/__tests__/provisioning.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { phoneLookupHash } from '@dpg/auth';
import { ensureItemPartition } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, profile_contact, user_identities } from '@api/db/postgres/schema';
import { redis } from '@api/db/secondary/redis';
import { apiConfig } from '@/config';
import { createAccount, findAccountBySubject, readContactKeys } from '@/services/accounts/account_store';
import { completeMinorSignup } from '@/services/auth/minor_signup';
import { provisionUserFromClaims } from '@/services/auth/provisioning';
import { selfSignup } from '@/services/auth/self_signup';
import { minorLinkKey } from '@/services/auth/minor_link';
import { assignProfileToChild } from '@/services/items/assign_subject';
import { countWards } from '@/services/minor_wards';

// Keycloak is not reachable here: the realm-user mark is read from this set,
// and the realm's users by phone from this map.
const marked = vi.hoisted(() => new Set<string>());
const realmByPhone = vi.hoisted(() => new Map<string, string>());
vi.mock('@/services/auth/participant_identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth/participant_identity')>()),
  readMinorSignupMark: async (sub: string) => (marked.has(sub) ? 'marked' : 'unmarked'),
  setMinorSignupMark: async (sub: string, on: boolean) => void (on ? marked.add(sub) : marked.delete(sub)),
}));
vi.mock('@/services/auth/keycloak_admin', () => ({
  KeycloakAdminClient: class {
    findByEmail = async () => [];
    findByPhone = async (phone: string) => {
      const id = realmByPhone.get(phone);
      return id ? [{ id }] : [];
    };
  },
}));
vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    authConfig: { ...actual.authConfig, keycloak_enabled: true },
    keycloakConfig: { ...actual.keycloakConfig, internal_base_url: 'http://kc', api_client_secret: 'test' },
  };
});

const NETWORK = 'minor_signup_net';
const DOMAIN = 'student';
const ITEM_TYPE = 'profile_1.0';
const YEAR = new Date().getUTCFullYear();

const log = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
} as unknown as FastifyBaseLogger;

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url && apiConfig.minor_sessions_enabled ? describe : describe.skip;

let seq = 0;
const freshPhone = (): string => {
  seq += 1;
  const digits = `${Date.now() % 1_000_000}${seq}`.padStart(9, '0').slice(-9);
  return `+919${digits}`;
};

async function seedGuardian(age: number | null = 40): Promise<{ id: string; phone: string }> {
  const id = randomUUID();
  const phone = freshPhone();
  const result = await createAccount({
    id,
    accountType: 'participant',
    subject: id,
    name: 'Guardian',
    email: null,
    emailVerified: false,
    phone,
    phoneVerified: true,
    actor: 'service:integration-test',
    account: { age },
  });
  if (!result.ok) throw new Error(`guardian seed failed: ${result.code}`);
  return { id, phone };
}

async function contactIdOf(phone: string): Promise<string | null> {
  const [row] = await db.select({ id: contact.id }).from(contact).where(eq(contact.phoneHash, phoneLookupHash(phone)));
  return row?.id ?? null;
}

/** Writes the pending link the guardian step would leave, and returns the sign-up id (the cookie value). */
async function pendingLink(
  sub: string,
  link: { shared: boolean; guardianId: string | null; phone: string; label: string; adultConfirmed?: boolean },
): Promise<string> {
  const signupId = randomUUID();
  await redis.set(
    minorLinkKey(sub),
    JSON.stringify({
      signup_id: signupId,
      shared: link.shared,
      guardian_account_id: link.guardianId,
      contact: { phone: link.phone },
      label: link.label,
      birth_year: YEAR - 12,
      network: NETWORK,
      adult_confirmed: link.adultConfirmed ?? false,
    }),
    'EX',
    900,
  );
  return signupId;
}

async function ownPhoneSignup(guardianId: string, label = 'Asha') {
  const sub = randomUUID();
  const phone = freshPhone();
  const signupId = await pendingLink(sub, { shared: false, guardianId, phone, label });
  return { sub, phone, signupId };
}

async function insertMinorProfile(owner: string, subjectContactId: string | null): Promise<string> {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, lifecycle_status, subject_birth_year)
    VALUES (${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, 'http://x', 'http://x/schema', ${owner}, 'draft', ${YEAR - 12})
    RETURNING item_id
  `);
  const itemId = inserted.rows[0]?.item_id;
  if (!itemId) throw new Error('item insert returned no id');
  if (subjectContactId) {
    await db.insert(profile_contact).values({
      itemId,
      itemNetwork: NETWORK,
      itemDomain: DOMAIN,
      itemType: ITEM_TYPE,
      contactId: subjectContactId,
      role: 'subject',
      createdBy: `account:${owner}`,
    });
  }
  return itemId;
}

const subjectIdentityOf = async (itemId: string): Promise<string | null> => {
  const [row] = await db
    .select({ id: profile_contact.subjectIdentityId })
    .from(profile_contact)
    .where(and(eq(profile_contact.itemId, itemId), eq(profile_contact.role, 'subject')));
  return row?.id ?? null;
};

const childRowsOf = (guardianId: string) =>
  db
    .select()
    .from(user_identities)
    .where(and(eq(user_identities.userId, guardianId), eq(user_identities.role, 'child')));

describeIf('minor-led sign-up callback (integration)', () => {
  beforeAll(async () => {
    await ensureItemPartition(db, NETWORK, DOMAIN);
  });

  it('link plus cookie creates the child row and binds it', async () => {
    const guardian = await seedGuardian();
    const { sub, phone, signupId } = await ownPhoneSignup(guardian.id);

    const result = await completeMinorSignup({ sub, signupId, log });

    expect(result.kind).toBe('bound');
    const rows = await childRowsOf(guardian.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: result.kind === 'bound' ? result.identityId : '',
      subject: sub,
      role: 'child',
      subjectContactId: await contactIdOf(phone),
      createdBy: `account:${guardian.id}`,
    });
    // The child's sub is never an account, and the link is used up.
    expect(await findAccountBySubject(sub)).toBeNull();
    expect(await redis.get(minorLinkKey(sub))).toBeNull();
  });

  it('no cookie creates nothing', async () => {
    const guardian = await seedGuardian();
    const { sub } = await ownPhoneSignup(guardian.id);

    expect(await completeMinorSignup({ sub, signupId: undefined, log })).toEqual({ kind: 'none' });
    expect(await completeMinorSignup({ sub, signupId: 'another-browser', log })).toEqual({ kind: 'none' });
    expect(await childRowsOf(guardian.id)).toHaveLength(0);
  });

  it('two siblings on a shared phone each get a row; a same-name sibling is refused', async () => {
    const guardian = await seedGuardian();
    const shared = (label: string) =>
      pendingLink(guardian.id, { shared: true, guardianId: null, phone: guardian.phone, label });

    const asha = await completeMinorSignup({ sub: guardian.id, signupId: await shared('Asha'), log });
    const ravi = await completeMinorSignup({ sub: guardian.id, signupId: await shared('Ravi'), log });
    expect(asha.kind).toBe('bound');
    expect(ravi.kind).toBe('bound');

    const again = await completeMinorSignup({ sub: guardian.id, signupId: await shared(' asha '), log });
    expect(again).toMatchObject({ kind: 'refused', refusal: { code: 'CHILD_NAME_TAKEN' } });

    const rows = await childRowsOf(guardian.id);
    expect(rows).toHaveLength(2);
    const guardianContact = (await readContactKeys(guardian.id))?.contactId;
    expect(rows.every((row) => row.subject === guardian.id && row.subjectContactId === guardianContact)).toBe(true);
    expect(await countWards(db, guardian.id)).toBe(2);
  });

  it("own-phone sign-up claims the guardian's unlinked profiles for that contact", async () => {
    const guardian = await seedGuardian();
    const { sub, phone, signupId } = await ownPhoneSignup(guardian.id);
    // The guardian made two profiles naming the child's phone before the child signed up,
    // and one naming their own phone.
    const childContact = await db.transaction(async (tx) => {
      const { findOrCreateContact } = await import('@/services/accounts/account_store');
      return findOrCreateContact(tx, { phone }, `account:${guardian.id}`);
    });
    const onChildPhone = [
      await insertMinorProfile(guardian.id, childContact),
      await insertMinorProfile(guardian.id, childContact),
    ];
    const onGuardianPhone = await insertMinorProfile(guardian.id, (await readContactKeys(guardian.id))?.contactId ?? null);

    const result = await completeMinorSignup({ sub, signupId, log });
    expect(result.kind).toBe('bound');
    const childId = result.kind === 'bound' ? result.identityId : '';

    for (const itemId of onChildPhone) expect(await subjectIdentityOf(itemId)).toBe(childId);
    expect(await subjectIdentityOf(onGuardianPhone)).toBeNull();
  });

  it('shared-phone sign-up claims none; the guardian assigns a profile once', async () => {
    const guardian = await seedGuardian();
    const guardianContact = (await readContactKeys(guardian.id))?.contactId ?? null;
    const before = await insertMinorProfile(guardian.id, guardianContact);
    const noSubject = await insertMinorProfile(guardian.id, null);
    const signupId = await pendingLink(guardian.id, {
      shared: true,
      guardianId: null,
      phone: guardian.phone,
      label: 'Asha',
    });

    const result = await completeMinorSignup({ sub: guardian.id, signupId, log });
    expect(result.kind).toBe('bound');
    const childId = result.kind === 'bound' ? result.identityId : '';
    expect(await subjectIdentityOf(before)).toBeNull();

    const assign = (itemId: string) =>
      assignProfileToChild({ itemId, identityId: childId, guardianId: guardian.id, actor: `account:${guardian.id}` });
    expect(await assign(before)).toEqual({ ok: true });
    expect(await subjectIdentityOf(before)).toBe(childId);
    expect(await assign(before)).toEqual({ ok: false, code: 'PROFILE_ALREADY_ASSIGNED' });

    // A profile with no subject link gets one, on the child's sign-in contact.
    expect(await assign(noSubject)).toEqual({ ok: true });
    expect(await subjectIdentityOf(noSubject)).toBe(childId);

    // Another guardian's profile, or row, is not found.
    const other = await seedGuardian();
    const othersProfile = await insertMinorProfile(other.id, null);
    expect(await assign(othersProfile)).toEqual({ ok: false, code: 'ITEM_NOT_FOUND' });
    expect(
      await assignProfileToChild({ itemId: othersProfile, identityId: childId, guardianId: other.id, actor: 'account:x' }),
    ).toEqual({ ok: false, code: 'IDENTITY_NOT_FOUND' });
  });

  it('concurrent sign-ups respect the cap', async () => {
    const guardian = await seedGuardian();
    const cap = apiConfig.max_wards_per_guardian;
    const signups = await Promise.all(Array.from({ length: cap + 2 }, () => ownPhoneSignup(guardian.id)));

    const results = await Promise.all(
      signups.map((s) => completeMinorSignup({ sub: s.sub, signupId: s.signupId, log })),
    );

    expect(results.filter((r) => r.kind === 'bound')).toHaveLength(cap);
    expect(
      results.filter((r) => r.kind === 'refused' && r.refusal.code === 'WARD_LIMIT_REACHED'),
    ).toHaveLength(2);
    expect(await childRowsOf(guardian.id)).toHaveLength(cap);
  });

  it("a linked child's own sign-in cannot become a guardian through the shared flow", async () => {
    const guardian = await seedGuardian();
    const child = await ownPhoneSignup(guardian.id);
    expect((await completeMinorSignup({ sub: child.sub, signupId: child.signupId, log })).kind).toBe('bound');

    const signupId = await pendingLink(child.sub, {
      shared: true,
      guardianId: null,
      phone: child.phone,
      label: 'Someone',
      adultConfirmed: true,
    });
    const result = await completeMinorSignup({ sub: child.sub, signupId, log });

    expect(result).toMatchObject({ kind: 'refused', refusal: { code: 'GUARDIAN_MUST_BE_ADULT' } });
    expect(await findAccountBySubject(child.sub)).toBeNull();
    expect(await childRowsOf(guardian.id)).toHaveLength(1);
  });

  it('parallel assigns of one profile to two children: exactly one succeeds', async () => {
    const guardian = await seedGuardian();
    const guardianContact = (await readContactKeys(guardian.id))?.contactId ?? null;
    const ids: string[] = [];
    for (const label of ['Asha', 'Ravi']) {
      const signupId = await pendingLink(guardian.id, { shared: true, guardianId: null, phone: guardian.phone, label });
      const bound = await completeMinorSignup({ sub: guardian.id, signupId, log });
      if (bound.kind !== 'bound') throw new Error('sign-up did not bind');
      ids.push(bound.identityId);
    }
    for (const subjectContact of [guardianContact, null]) {
      const itemId = await insertMinorProfile(guardian.id, subjectContact);
      const results = await Promise.all(
        ids.map((identityId) =>
          assignProfileToChild({ itemId, identityId, guardianId: guardian.id, actor: `account:${guardian.id}` }),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: 'PROFILE_ALREADY_ASSIGNED' }]);
      const links = await db
        .select({ id: profile_contact.subjectIdentityId })
        .from(profile_contact)
        .where(and(eq(profile_contact.itemId, itemId), eq(profile_contact.role, 'subject')));
      expect(links).toHaveLength(1);
    }
  });

  it("refuses to assign a profile whose subject link is on another child's contact", async () => {
    const guardian = await seedGuardian();
    const asha = await ownPhoneSignup(guardian.id, 'Asha');
    const ravi = await ownPhoneSignup(guardian.id, 'Ravi');
    const ashaRow = await completeMinorSignup({ sub: asha.sub, signupId: asha.signupId, log });
    const raviRow = await completeMinorSignup({ sub: ravi.sub, signupId: ravi.signupId, log });
    if (ashaRow.kind !== 'bound' || raviRow.kind !== 'bound') throw new Error('sign-up did not bind');

    // A later profile about Asha, on Asha's contact, not yet claimed.
    const itemId = await insertMinorProfile(guardian.id, await contactIdOf(asha.phone));
    const assign = (identityId: string) =>
      assignProfileToChild({ itemId, identityId, guardianId: guardian.id, actor: `account:${guardian.id}` });

    expect(await assign(raviRow.identityId)).toEqual({ ok: false, code: 'SUBJECT_CONTACT_MISMATCH' });
    expect(await subjectIdentityOf(itemId)).toBeNull();
    expect(await assign(ashaRow.identityId)).toEqual({ ok: true });
  });

  it("an expired sign-up's realm user gets no account; restarting the sign-up works", async () => {
    const guardian = await seedGuardian();
    const childSub = randomUUID();
    const childPhone = freshPhone();
    marked.add(childSub);
    const loginClaims = {
      sub: childSub,
      iss: 'http://kc/realms/bluedots',
      aud: ['signals-ui'],
      azp: 'signals-ui',
      exp: 9999999999,
      phone_number: childPhone,
      phone_number_verified: true,
    } as Parameters<typeof provisionUserFromClaims>[0];

    // No pending link (it expired): the login is refused and nothing is written.
    expect(await provisionUserFromClaims(loginClaims, log)).toMatchObject({ ok: false, code: 'MINOR_SIGNUP_EXPIRED' });
    expect(await findAccountBySubject(childSub)).toBeNull();
    expect(await contactIdOf(childPhone)).toBeNull();

    // Starting again writes a fresh link; the callback binds the child row.
    const signupId = await pendingLink(childSub, { shared: false, guardianId: guardian.id, phone: childPhone, label: 'Asha' });
    expect((await completeMinorSignup({ sub: childSub, signupId, log })).kind).toBe('bound');
    expect(await findAccountBySubject(childSub)).toBeNull();
    expect(await childRowsOf(guardian.id)).toHaveLength(1);
  });

  it("an unrelated contact's first login still creates its account while sign-ups are pending", async () => {
    const guardian = await seedGuardian();
    await ownPhoneSignup(guardian.id); // a pending link on someone else's login
    const sub = randomUUID();
    const phone = freshPhone();

    const result = await provisionUserFromClaims(
      {
        sub,
        iss: 'http://kc/realms/bluedots',
        aud: ['signals-ui'],
        azp: 'signals-ui',
        exp: 9999999999,
        phone_number: phone,
        phone_number_verified: true,
      } as Parameters<typeof provisionUserFromClaims>[0],
      log,
    );

    expect(result).toMatchObject({ ok: true });
    expect((await findAccountBySubject(sub))?.id).toBe(sub);
  });

  it("the holder of a contact takes over a realm user left by an expired sign-up through the ordinary sign-up", async () => {
    const straySub = randomUUID();
    const phone = freshPhone();
    marked.add(straySub);
    realmByPhone.set(phone, straySub);
    const loginClaims = {
      sub: straySub,
      iss: 'http://kc/realms/bluedots',
      aud: ['signals-ui'],
      azp: 'signals-ui',
      exp: 9999999999,
      phone_number: phone,
      phone_number_verified: true,
    } as Parameters<typeof provisionUserFromClaims>[0];
    expect(await provisionUserFromClaims(loginClaims, log)).toMatchObject({ ok: false, code: 'MINOR_SIGNUP_EXPIRED' });

    const signup = await selfSignup({ name: 'Ravi', phoneNumber: phone, age: 30 }, log);

    expect(signup).toEqual({ ok: true, alreadyRegistered: false });
    expect(marked.has(straySub)).toBe(false);
    expect(await provisionUserFromClaims(loginClaims, log)).toMatchObject({ ok: true });
    expect((await findAccountBySubject(straySub))?.id).toBe(straySub);
  });

  it('keeps the mark while a sign-up is pending on that realm user', async () => {
    const guardian = await seedGuardian();
    const { sub, phone } = await ownPhoneSignup(guardian.id);
    marked.add(sub);
    realmByPhone.set(phone, sub);

    const signup = await selfSignup({ name: 'Ravi', phoneNumber: phone, age: 30 }, log);

    expect(signup).toEqual({ ok: true, alreadyRegistered: true });
    expect(marked.has(sub)).toBe(true);
  });
});

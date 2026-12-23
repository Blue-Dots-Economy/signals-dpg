import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, user_identities, users } from '@api/db/postgres/schema';
import { childLabelHash, encryptPiiBlob, getPiiKey, phoneLookupHash } from '@dpg/auth';
import { uuidv7 } from '@api/db/postgres/uuidv7';
import {
  createAccount,
  deleteAccount,
  deleteContactIfOrphan,
  findIdentitiesBySubject,
  findIdentityForSubject,
  readIdentityLabel,
  findAccountByEmail,
  findAccountById,
  findAccountByPhone,
  findAccountBySubject,
  findAccountsByIds,
  readContact,
  readContacts,
  updateContact,
  type NewAccount,
} from '../account_store';

const tag = `as${Date.now()}`;
let n = 0;
const createdIds: string[] = [];

// Distinct valid E.164 numbers per call, so runs never collide.
const freshPhone = () => `+9199${String(Date.now() % 100000).padStart(5, '0')}${String(n++).padStart(3, '0')}`;

const input = (over: Partial<NewAccount> = {}): NewAccount => ({
  id: uuidv7(),
  accountType: 'participant',
  subject: `${tag}-sub-${n++}`,
  name: 'Asha Rao',
  email: null,
  emailVerified: false,
  phone: freshPhone(),
  phoneVerified: false,
  actor: 'service:test',
  ...over,
});

const make = async (over: Partial<NewAccount> = {}) => {
  const i = input(over);
  const r = await createAccount(i);
  if (!r.ok) throw new Error(`create failed: ${r.code}`);
  createdIds.push(r.id);
  return i;
};

afterAll(async () => {
  if (!createdIds.length) return;
  const rows = await db.select({ c: users.contactId }).from(users).where(inArray(users.id, createdIds));
  await db.delete(users).where(inArray(users.id, createdIds));
  const cids = rows.flatMap((r) => (r.c ? [r.c] : []));
  if (cids.length) await db.delete(contact).where(inArray(contact.id, cids));
});

describe('account store (integration)', () => {
  it('creates a participant with contact and identity and finds it by subject, phone and email', async () => {
    const email = `${tag}a@b.org`;
    const i = await make({ phone: '+919876543210', email });
    const bySubject = await findAccountBySubject(i.subject);
    expect(bySubject?.id).toBe(i.id);
    expect(bySubject?.contactId).not.toBeNull();
    expect((await findAccountByPhone('+91 98765 43210'))?.id).toBe(i.id);
    expect((await findAccountByEmail(`  ${email.toUpperCase()}`))?.id).toBe(i.id);
  });

  it('reads decrypted contact details', async () => {
    const email = `${tag}r@b.org`;
    const i = await make({ email, emailVerified: true });
    const c = await readContact(i.id);
    expect(c).toEqual({
      name: 'Asha Rao',
      email,
      phone: i.phone,
      emailVerified: true,
      phoneVerified: false,
    });
  });

  it('returns all-null contact details for a service account', async () => {
    const i = await make({ accountType: 'service', phone: null, name: null });
    expect(await readContact(i.id)).toEqual({
      name: null,
      email: null,
      phone: null,
      emailVerified: false,
      phoneVerified: false,
    });
  });

  it('returns null name when none is stored', async () => {
    const i = await make({ name: null });
    expect((await readContact(i.id))?.name).toBeNull();
    expect(await readContact(uuidv7())).toBeNull();
  });

  it('refuses a second account on the same phone with IDENTITY_CONFLICT and writes nothing', async () => {
    const first = await make();
    const second = input({ phone: first.phone });
    const r = await createAccount(second);
    expect(r).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
    expect(await findAccountBySubject(second.subject)).toBeNull();
    const rows = await db.select().from(users).where(eq(users.id, second.id));
    expect(rows).toHaveLength(0);
    const ids = await db.select().from(user_identities).where(eq(user_identities.subject, second.subject));
    expect(ids).toHaveLength(0);
  });

  it('refuses a participant with no phone or email with CONTACT_REQUIRED', async () => {
    const i = input({ phone: null, email: null });
    expect(await createAccount(i)).toMatchObject({ ok: false, code: 'CONTACT_REQUIRED' });
    expect(await findAccountBySubject(i.subject)).toBeNull();
  });

  it('updateContact changes the email, re-hashes it and clears email_verified_at', async () => {
    const oldEmail = `${tag}o@b.org`;
    const newEmail = `${tag}n@b.org`;
    const i = await make({ email: oldEmail, emailVerified: true });
    const before = (await db.select().from(users).where(eq(users.id, i.id)))[0];
    expect(await updateContact(i.id, { email: newEmail }, 'service:test')).toEqual({ ok: true });
    expect((await findAccountByEmail(newEmail))?.id).toBe(i.id);
    expect(await findAccountByEmail(oldEmail)).toBeNull();
    const c = await readContact(i.id);
    expect(c?.email).toBe(newEmail);
    expect(c?.emailVerified).toBe(false);
    const [row] = await db.select().from(contact).where(eq(contact.id, before?.contactId ?? ''));
    expect(row?.emailVerifiedAt).toBeNull();
    expect(row?.version).toBe(2);
  });

  it('does not set email_verified_at when the same patch clears the email', async () => {
    const i = await make({ email: `${tag}c@b.org` });
    expect(await updateContact(i.id, { email: null, emailVerified: true }, 'service:test')).toEqual({ ok: true });
    const acc = await findAccountBySubject(i.subject);
    const [row] = await db.select().from(contact).where(eq(contact.id, acc?.contactId ?? ''));
    expect(row?.emailHash).toBeNull();
    expect(row?.emailEnc).toBeNull();
    expect(row?.emailVerifiedAt).toBeNull();
  });

  it('refuses to clear the last contact value with CONTACT_REQUIRED and writes nothing', async () => {
    const i = await make({ phone: null, email: `${tag}l@b.org` });
    const r = await updateContact(i.id, { email: null, name: 'Changed' }, 'service:test');
    expect(r).toMatchObject({ ok: false, code: 'CONTACT_REQUIRED' });
    const c = await readContact(i.id);
    expect(c?.email).toBe(`${tag}l@b.org`);
    expect(c?.name).toBe('Asha Rao');
  });

  it('rolls back the contact and account when the identity subject already exists', async () => {
    const first = await make();
    const second = input({ subject: first.subject });
    expect(await createAccount(second)).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
    expect(await findAccountByPhone(second.phone ?? '')).toBeNull();
    expect(await db.select().from(users).where(eq(users.id, second.id))).toHaveLength(0);
  });

  it("findAccountByPhone returns null for 'not a phone'", async () => {
    expect(await findAccountByPhone('not a phone')).toBeNull();
  });

  it('findAccountById finds a participant and a service account, and null for an unknown id', async () => {
    const person = await make();
    const service = await make({ accountType: 'service', phone: null, name: 'svc' });
    expect((await findAccountById(person.id))?.accountType).toBe('participant');
    expect((await findAccountById(service.id))?.accountType).toBe('service');
    expect(await findAccountById(uuidv7())).toBeNull();
    expect(await findAccountById('usr_not-a-uuid')).toBeNull();
  });

  it('maps an existing account id (users_pkey) to IDENTITY_CONFLICT', async () => {
    const first = await make();
    const again = await createAccount(input({ id: first.id, subject: `${tag}-other-${n++}` }));
    expect(again).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
  });

  it('deleteAccount removes the account, its identity and its contact', async () => {
    const i = await make({ email: `${tag}del@b.org` });
    const before = await findAccountById(i.id);
    await deleteAccount(i.id);
    expect(await findAccountById(i.id)).toBeNull();
    expect(await findAccountBySubject(i.subject)).toBeNull();
    expect(await db.select().from(user_identities).where(eq(user_identities.userId, i.id))).toHaveLength(0);
    expect(await db.select().from(contact).where(eq(contact.id, before?.contactId ?? ''))).toHaveLength(0);
  });

  it('deleteAccount keeps a contact another account still uses', async () => {
    const i = await make();
    const owner = await findAccountById(i.id);
    const sharerId = uuidv7();
    await db.insert(users).values({
      id: sharerId,
      accountType: 'service',
      contactId: owner?.contactId ?? null,
      createdBy: 'service:test',
      updatedBy: 'service:test',
    });
    createdIds.push(sharerId);
    await deleteAccount(i.id);
    expect(await findAccountById(i.id)).toBeNull();
    expect(await db.select().from(contact).where(eq(contact.id, owner?.contactId ?? ''))).toHaveLength(1);
  });

  it('deleteAccount of an unknown or non-uuid id is a no-op', async () => {
    await expect(deleteAccount(uuidv7())).resolves.toBeUndefined();
    await expect(deleteAccount('usr_not-a-uuid')).resolves.toBeUndefined();
  });

  it('findAccountsByIds and readContacts read many accounts in one call, skipping unknown ids', async () => {
    const a = await make({ email: `${tag}many-a@b.org`, name: 'A One' });
    const b = await make({ name: 'B Two' });
    const ids = [a.id, b.id, uuidv7(), 'usr_not-a-uuid'];
    const rows = await findAccountsByIds(ids);
    expect(rows.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    const contacts = await readContacts(ids);
    expect(contacts.size).toBe(2);
    expect(contacts.get(a.id)).toMatchObject({ name: 'A One', email: `${tag}many-a@b.org`, phone: a.phone });
    expect(contacts.get(b.id)).toMatchObject({ name: 'B Two', email: null, phone: b.phone });
    expect(await findAccountsByIds([])).toEqual([]);
    expect((await readContacts([])).size).toBe(0);
  });

  describe('child identity rows', () => {
    const addChild = async (subject: string, userId: string, contactId: string, name: string) => {
      const [row] = await db
        .insert(user_identities)
        .values({
          provider: 'keycloak',
          subject,
          userId,
          role: 'child',
          subjectContactId: contactId,
          labelEnc: 'enc',
          labelHash: childLabelHash(name),
          createdBy: 'service:test',
        })
        .returning();
      if (!row) throw new Error('insert returned no row');
      return row;
    };

    const namedContact = async (phone: string) => {
      const [row] = await db
        .insert(contact)
        .values({ phoneEnc: 'enc', phoneHash: phoneLookupHash(phone), createdBy: 'service:test', updatedBy: 'service:test' })
        .returning();
      if (!row) throw new Error('insert returned no row');
      return row;
    };

    it('findAccountBySubject reads the owner row only', async () => {
      const g = await make();
      const owner = await findAccountById(g.id);
      await addChild(g.subject, g.id, owner?.contactId ?? '', 'Asha');
      expect((await findAccountBySubject(g.subject))?.id).toBe(g.id);
      // A subject with only a child row has no account of its own.
      const childOnly = `${tag}-child-only-${n++}`;
      await addChild(childOnly, g.id, owner?.contactId ?? '', 'Ravi');
      expect(await findAccountBySubject(childOnly)).toBeNull();
    });

    it('finds every row of a subject, owner first, and one row only for its own subject', async () => {
      const g = await make();
      const owner = await findAccountById(g.id);
      const kid = await addChild(g.subject, g.id, owner?.contactId ?? '', 'Asha');
      const other = await make();

      const rows = await findIdentitiesBySubject(g.subject);
      expect(rows.map((r) => r.role)).toEqual(['owner', 'child']);
      expect(rows[1]).toEqual({ id: kid.id, userId: g.id, role: 'child', subjectContactId: owner?.contactId });

      expect(await findIdentityForSubject(kid.id, g.subject)).toEqual(rows[1]);
      expect(await findIdentityForSubject(kid.id, other.subject)).toBeNull();
      expect(await findIdentityForSubject('not-a-uuid', g.subject)).toBeNull();
    });

    it('readIdentityLabel decrypts a child name and is null for an owner row', async () => {
      const g = await make();
      const owner = await findAccountById(g.id);
      const [kid] = await db
        .insert(user_identities)
        .values({
          provider: 'keycloak',
          subject: g.subject,
          userId: g.id,
          role: 'child',
          subjectContactId: owner?.contactId ?? '',
          labelEnc: encryptPiiBlob('Asha', getPiiKey()),
          labelHash: childLabelHash('Asha'),
          createdBy: 'service:test',
        })
        .returning();
      const ownerRow = (await findIdentitiesBySubject(g.subject))[0];

      expect(await readIdentityLabel(kid?.id ?? '')).toBe('Asha');
      expect(await readIdentityLabel(ownerRow?.id ?? '')).toBeNull();
    });

    it('an identity row keeps its contact from orphan deletion', async () => {
      const g = await make();
      const childPhone = freshPhone();
      const own = await namedContact(childPhone);
      await addChild(`${tag}-kid-${n++}`, g.id, own.id, 'Asha');
      expect(await db.transaction((tx) => deleteContactIfOrphan(tx, own.id))).toBe(false);
      expect(await db.select().from(contact).where(eq(contact.id, own.id))).toHaveLength(1);
    });

    it('contact merge moves subject_contact_id', async () => {
      const g = await make();
      const guardian = await findAccountById(g.id);
      const childPhone = freshPhone();
      const own = await namedContact(childPhone);
      const child = await addChild(`${tag}-kid-${n++}`, g.id, own.id, 'Asha');

      // The guardian proves the child's phone, so its contact merges into theirs.
      expect(await updateContact(g.id, { phone: childPhone, phoneVerified: true }, 'service:test')).toEqual({ ok: true });

      const [moved] = await db.select().from(user_identities).where(eq(user_identities.id, child.id));
      expect(moved?.subjectContactId).toBe(guardian?.contactId);
      expect(await db.select().from(contact).where(eq(contact.id, own.id))).toHaveLength(0);
    });
  });
});

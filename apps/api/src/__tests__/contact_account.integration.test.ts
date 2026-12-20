import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, user_identities, users } from '@api/db/postgres/schema';

const by = { createdBy: 'service:test', updatedBy: 'service:test' };
const tag = `t${Date.now()}`;
let n = 0;
const fresh = (kind: string) => `${tag}-${kind}-${n++}`;

const contactIds: string[] = [];
const userIds: string[] = [];

const addContact = async (email: string | null = null) => {
  const [row] = await db
    .insert(contact)
    .values({ ...by, phoneEnc: 'enc', phoneHash: fresh('p'), emailEnc: email && 'enc', emailHash: email })
    .returning();
  if (!row) throw new Error('insert returned no row');
  contactIds.push(row.id);
  return row;
};

const addUser = async (accountType: 'participant' | 'service', contactId: string | null) => {
  const [row] = await db.insert(users).values({ ...by, accountType, contactId }).returning();
  if (!row) throw new Error('insert returned no row');
  userIds.push(row.id);
  return row;
};

// drizzle wraps the driver error; the Postgres code is on `cause`.
const pgCode = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (err) {
    const cause: unknown = err instanceof Error ? err.cause : undefined;
    if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') {
      return cause.code;
    }
    return 'unknown';
  }
  return undefined;
};

afterAll(async () => {
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
  if (contactIds.length) await db.delete(contact).where(inArray(contact.id, contactIds));
});

describe('contact, users and user_identities (integration)', () => {
  it('inserts a phone-only contact with a v7 id and version 1', async () => {
    const c = await addContact();
    expect(c.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(c.version).toBe(1);
    expect(c.emailHash).toBeNull();
  });

  it('refuses a second contact with the same phone or email hash', async () => {
    const c = await addContact(fresh('e'));
    const dupPhone = db.insert(contact).values({ ...by, phoneEnc: 'enc', phoneHash: c.phoneHash });
    expect(await pgCode(dupPhone)).toBe('23505');
    const dupEmail = db
      .insert(contact)
      .values({ ...by, phoneEnc: 'enc', phoneHash: fresh('p'), emailEnc: 'enc', emailHash: c.emailHash });
    expect(await pgCode(dupEmail)).toBe('23505');
  });

  it('allows several contacts without an email', async () => {
    const a = await addContact();
    const b = await addContact();
    expect([a.emailHash, b.emailHash]).toEqual([null, null]);
    expect(a.id).not.toBe(b.id);
  });

  it('allows an email-only contact and several of them', async () => {
    const rows = await db
      .insert(contact)
      .values([
        { ...by, emailEnc: 'enc', emailHash: fresh('e') },
        { ...by, emailEnc: 'enc', emailHash: fresh('e') },
      ])
      .returning();
    contactIds.push(...rows.map((r) => r.id));
    expect(rows.map((r) => r.phoneHash)).toEqual([null, null]);
  });

  it('refuses a contact with neither phone nor email', async () => {
    expect(await pgCode(db.insert(contact).values({ ...by }))).toBe('23514');
  });

  it('refuses a phone without its hash, or an email without its hash', async () => {
    expect(await pgCode(db.insert(contact).values({ ...by, phoneEnc: 'enc' }))).toBe('23514');
    expect(
      await pgCode(db.insert(contact).values({ ...by, phoneEnc: 'enc', phoneHash: fresh('p'), emailEnc: 'enc' })),
    ).toBe('23514');
  });

  it('requires a contact on a participant but not on a service account', async () => {
    const noContact = db.insert(users).values({ ...by, accountType: 'participant', contactId: null });
    expect(await pgCode(noContact)).toBe('23514');
    const svc = await addUser('service', null);
    expect(svc.banned).toBe(false);
  });

  it('allows one account per contact per type', async () => {
    const c = await addContact();
    await addUser('participant', c.id);
    expect(await pgCode(addUser('participant', c.id))).toBe('23505');
    await addUser('service', c.id);
  });

  it('refuses to delete a contact an account uses', async () => {
    const c = await addContact();
    await addUser('participant', c.id);
    expect(await pgCode(db.delete(contact).where(eq(contact.id, c.id)))).toBe('23503');
  });

  it('keeps one account per sign-in identity and drops identities with the account', async () => {
    const c = await addContact();
    const u = await addUser('participant', c.id);
    const subject = fresh('sub');
    await db.insert(user_identities).values({ provider: 'keycloak', subject, userId: u.id, createdBy: 'service:test' });
    const other = await addUser('service', null);
    const dup = db
      .insert(user_identities)
      .values({ provider: 'keycloak', subject, userId: other.id, createdBy: 'service:test' });
    expect(await pgCode(dup)).toBe('23505');

    await db.delete(users).where(eq(users.id, u.id));
    const left = await db.select().from(user_identities).where(eq(user_identities.subject, subject));
    expect(left).toEqual([]);
  });
});

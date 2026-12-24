/**
 * `user_identities` owner and child rows against Postgres.
 *
 *   pnpm --filter api test:integration src/__tests__/contact_account.schema.integration.test.ts
 */
import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, user_identities, users } from '@api/db/postgres/schema';
import { childLabelHash } from '@dpg/auth';

const by = { createdBy: 'service:test', updatedBy: 'service:test' };
const tag = `ui${Date.now()}`;
let n = 0;
const fresh = (kind: string) => `${tag}-${kind}-${n++}`;

const contactIds: string[] = [];
const userIds: string[] = [];

const addContact = async () => {
  const [row] = await db.insert(contact).values({ ...by, phoneEnc: 'enc', phoneHash: fresh('p') }).returning();
  if (!row) throw new Error('insert returned no row');
  contactIds.push(row.id);
  return row;
};

const addGuardian = async () => {
  const c = await addContact();
  const [row] = await db.insert(users).values({ ...by, accountType: 'participant', contactId: c.id }).returning();
  if (!row) throw new Error('insert returned no row');
  userIds.push(row.id);
  return { account: row, contact: c };
};

const ownerRow = (subject: string, userId: string) => ({
  provider: 'keycloak',
  subject,
  userId,
  createdBy: 'service:test',
});

const childRow = (subject: string, userId: string, contactId: string, name: string) => ({
  ...ownerRow(subject, userId),
  role: 'child' as const,
  subjectContactId: contactId,
  labelEnc: 'enc',
  labelHash: childLabelHash(name),
});

// drizzle wraps the driver error; the Postgres fields are on `cause`.
const pgError = async (p: Promise<unknown>): Promise<{ code?: string; constraint?: string } | undefined> => {
  try {
    await p;
  } catch (err) {
    const cause: unknown = err instanceof Error ? err.cause : undefined;
    if (cause && typeof cause === 'object') {
      const code = 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
      const constraint = 'constraint' in cause && typeof cause.constraint === 'string' ? cause.constraint : undefined;
      return { code, constraint };
    }
    return { code: 'unknown' };
  }
  return undefined;
};

afterAll(async () => {
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
  if (contactIds.length) await db.delete(contact).where(inArray(contact.id, contactIds));
});

describe('user_identities owner and child rows (integration)', () => {
  it('one subject holds an owner row and two child rows with different names', async () => {
    const g = await addGuardian();
    const subject = fresh('s');
    await db.insert(user_identities).values(ownerRow(subject, g.account.id));
    await db.insert(user_identities).values([
      childRow(subject, g.account.id, g.contact.id, 'Asha'),
      childRow(subject, g.account.id, g.contact.id, 'Ravi'),
    ]);
    const rows = await db.select().from(user_identities).where(eq(user_identities.subject, subject));
    expect(rows.map((r) => r.role).sort()).toEqual(['child', 'child', 'owner']);
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    for (const r of rows) {
      expect(r.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it('refuses a second owner row (user_identities_owner_unique)', async () => {
    const g = await addGuardian();
    const subject = fresh('s');
    await db.insert(user_identities).values(ownerRow(subject, g.account.id));
    const err = await pgError(db.insert(user_identities).values(ownerRow(subject, g.account.id)));
    expect(err).toEqual({ code: '23505', constraint: 'user_identities_owner_unique' });
  });

  it('refuses two children with the same name on one subject, case-insensitively', async () => {
    const g = await addGuardian();
    const subject = fresh('s');
    await db.insert(user_identities).values(childRow(subject, g.account.id, g.contact.id, 'Asha'));
    const err = await pgError(
      db.insert(user_identities).values(childRow(subject, g.account.id, g.contact.id, ' ASHA ')),
    );
    expect(err).toEqual({ code: '23505', constraint: 'user_identities_child_name_unique' });
    // The same name on another subject is a different child.
    await db.insert(user_identities).values(childRow(fresh('s'), g.account.id, g.contact.id, 'Asha'));
  });

  it('refuses a child row without contact or label (child_fields_chk)', async () => {
    const g = await addGuardian();
    const noContact = { ...childRow(fresh('s'), g.account.id, g.contact.id, 'Asha'), subjectContactId: null };
    expect(await pgError(db.insert(user_identities).values(noContact))).toEqual({
      code: '23514',
      constraint: 'user_identities_child_fields_chk',
    });
    const noLabel = { ...childRow(fresh('s'), g.account.id, g.contact.id, 'Asha'), labelEnc: null };
    expect(await pgError(db.insert(user_identities).values(noLabel))).toEqual({
      code: '23514',
      constraint: 'user_identities_child_fields_chk',
    });
    const ownerWithLabel = { ...ownerRow(fresh('s'), g.account.id), labelEnc: 'enc', labelHash: 'h' };
    expect(await pgError(db.insert(user_identities).values(ownerWithLabel))).toEqual({
      code: '23514',
      constraint: 'user_identities_child_fields_chk',
    });
    const badRole = { ...ownerRow(fresh('s'), g.account.id), role: 'sibling' };
    expect((await pgError(db.execute(sql`
      INSERT INTO user_identities (provider, subject, user_id, created_by, role)
      VALUES (${badRole.provider}, ${badRole.subject}, ${badRole.userId}, ${badRole.createdBy}, ${badRole.role})
    `)))?.code).toBe('23514');
  });

  it('existing rows get an id and role owner after migration', async () => {
    // A row written without the new columns, as rows written before the
    // migration were, takes the column defaults.
    const g = await addGuardian();
    const subject = fresh('s');
    await db.execute(sql`
      INSERT INTO user_identities (provider, subject, user_id, created_by)
      VALUES ('keycloak', ${subject}, ${g.account.id}, 'service:test')
    `);
    const [row] = await db.select().from(user_identities).where(eq(user_identities.subject, subject));
    expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.role).toBe('owner');
    expect([row?.subjectContactId, row?.labelEnc, row?.labelHash]).toEqual([null, null, null]);
    const missing = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM user_identities WHERE id IS NULL OR role IS NULL`,
    );
    expect(missing.rows[0]?.n).toBe(0);
  });
});

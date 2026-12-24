/**
 * `profile_contact.subject_identity_id` against Postgres.
 *
 *   pnpm --filter api test:integration src/__tests__/profile_contact.schema.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, profile_contact, user_identities, users } from '@api/db/postgres/schema';
import { childLabelHash } from '@dpg/auth';
import { ensureItemPartition } from '@dpg/database';

const NETWORK = 'pcs_test_net';
const DOMAIN = 'seeker';
const ITEM_TYPE = 'profile_1.0';
const by = { createdBy: 'service:test', updatedBy: 'service:test' };
const tag = randomUUID().slice(0, 8);
let n = 0;

const contactIds: string[] = [];
const userIds: string[] = [];
const itemIds: string[] = [];

const seedGuardianWithChild = async () => {
  const [c] = await db.insert(contact).values({ ...by, phoneEnc: 'enc', phoneHash: `${tag}-p-${n++}` }).returning();
  if (!c) throw new Error('insert returned no row');
  contactIds.push(c.id);
  const [u] = await db.insert(users).values({ ...by, accountType: 'participant', contactId: c.id }).returning();
  if (!u) throw new Error('insert returned no row');
  userIds.push(u.id);
  const [child] = await db
    .insert(user_identities)
    .values({
      provider: 'keycloak',
      subject: `${tag}-s-${n++}`,
      userId: u.id,
      role: 'child',
      subjectContactId: c.id,
      labelEnc: 'enc',
      labelHash: childLabelHash('Asha'),
      createdBy: 'service:test',
    })
    .returning();
  if (!child) throw new Error('insert returned no row');
  return { guardian: u, contact: c, child };
};

const insertItem = async (owner: string): Promise<string> => {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, lifecycle_status)
    VALUES (${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, 'http://x', 'http://x/schema', ${owner}, 'draft')
    RETURNING item_id
  `);
  const itemId = inserted.rows[0]?.item_id;
  if (!itemId) throw new Error('item insert returned no id');
  itemIds.push(itemId);
  return itemId;
};

const link = (itemId: string, contactId: string, role: string, subjectIdentityId: string | null) => ({
  itemId,
  itemNetwork: NETWORK,
  itemDomain: DOMAIN,
  itemType: ITEM_TYPE,
  contactId,
  role,
  subjectIdentityId,
  createdBy: 'service:test',
});

const pgCode = async (p: Promise<unknown>): Promise<{ code?: string; constraint?: string } | undefined> => {
  try {
    await p;
  } catch (err) {
    const cause: unknown = err instanceof Error ? err.cause : undefined;
    if (cause && typeof cause === 'object') {
      return {
        code: 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined,
        constraint: 'constraint' in cause && typeof cause.constraint === 'string' ? cause.constraint : undefined,
      };
    }
    return { code: 'unknown' };
  }
  return undefined;
};

beforeAll(async () => {
  await ensureItemPartition(db, NETWORK, DOMAIN);
});

afterAll(async () => {
  if (itemIds.length) {
    await db.delete(profile_contact).where(inArray(profile_contact.itemId, itemIds));
    await db.execute(sql`DELETE FROM items WHERE item_network = ${NETWORK} AND item_id IN ${sql.raw(
      `(${itemIds.map((id) => `'${id}'`).join(',')})`,
    )}`);
  }
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
  if (contactIds.length) await db.delete(contact).where(inArray(contact.id, contactIds));
});

describe('profile_contact.subject_identity_id (integration)', () => {
  it('subject_identity_id only on a subject row', async () => {
    const s = await seedGuardianWithChild();
    const itemId = await insertItem(s.guardian.id);
    await db.insert(profile_contact).values(link(itemId, s.contact.id, 'subject', s.child.id));
    expect(await pgCode(db.insert(profile_contact).values(link(itemId, s.contact.id, 'hiring_manager', s.child.id)))).toEqual({
      code: '23514',
      constraint: 'profile_contact_subject_identity_chk',
    });
    const [row] = await db.select().from(profile_contact).where(eq(profile_contact.itemId, itemId));
    expect(row?.subjectIdentityId).toBe(s.child.id);
  });

  it('deleting a child identity row nulls the link and keeps the profile', async () => {
    const s = await seedGuardianWithChild();
    const itemId = await insertItem(s.guardian.id);
    await db.insert(profile_contact).values(link(itemId, s.contact.id, 'subject', s.child.id));

    await db.delete(user_identities).where(eq(user_identities.id, s.child.id));

    const links = await db.select().from(profile_contact).where(eq(profile_contact.itemId, itemId));
    expect(links.map((l) => [l.role, l.subjectIdentityId])).toEqual([['subject', null]]);
    const items = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM items WHERE item_network = ${NETWORK} AND item_id = ${itemId}`,
    );
    expect(items.rows[0]?.n).toBe(1);
  });
});

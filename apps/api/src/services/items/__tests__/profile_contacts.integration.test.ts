/**
 * `syncProfileContacts` / `removeProfileContacts` against Postgres (#1047).
 *
 *   pnpm --filter api test:integration src/services/items/__tests__/profile_contacts.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, profile_contact } from '@api/db/postgres/schema';
import { emailLookupHash, phoneLookupHash } from '@dpg/auth';
import { ensureItemPartition } from '@dpg/database';
import { parseNetworkConfigDocument } from '@dpg/schemas';
import { createAccount, deleteAccount } from '@/services/accounts/account_store';
import { removeProfileContacts, syncProfileContacts } from '../profile_contacts';

const NETWORK = 'pc_test_net';
const DOMAIN = 'provider';
const ITEM_TYPE = 'job_1.0';

vi.mock('@/network_configs', () => ({
  getNetworkConfigById: async (id: string) => {
    if (id !== NETWORK) throw new Error(`Network "${id}" is not configured.`);
    return parseNetworkConfigDocument({
      id: NETWORK,
      domains: [
        {
          id: DOMAIN,
          item_schemas: {
            [ITEM_TYPE]: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                hmPhone: { type: 'string' },
                hmEmail: { type: 'string' },
              },
            },
          },
          status_rules: [{ status: 'active', when: 'default' }],
          named_contacts: [{ role: 'hiring_manager', phone: 'hmPhone', email: 'hmEmail' }],
        },
      ],
      instances: [],
    });
  },
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
let seq = 0;
// A unique, valid Indian mobile per call, so runs never collide.
const freshPhone = (): string => {
  seq += 1;
  const digits = `${Date.now() % 1_000_000}${seq}`.padStart(9, '0').slice(-9);
  return `+919${digits}`;
};

const accountIds: string[] = [];
const itemIds: string[] = [];
const contactHashes: string[] = [];

const seedOwner = async (phone: string | null = null, email: string | null = null): Promise<string> => {
  const id = randomUUID();
  const result = await createAccount({
    id,
    accountType: 'participant',
    subject: `sub-${id}`,
    name: 'owner',
    email: email ?? `owner-${id}@signals.local`,
    emailVerified: true,
    phone,
    phoneVerified: phone !== null,
    actor: 'service:integration-test',
  });
  if (!result.ok) throw new Error(`account seed failed: ${result.code}`);
  accountIds.push(id);
  return id;
};

const insertItem = async (owner: string): Promise<string> => {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, lifecycle_status)
    VALUES (${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, 'http://x', 'http://x/schema', ${owner}, 'live')
    RETURNING item_id
  `);
  const itemId = inserted.rows[0]?.item_id;
  if (!itemId) throw new Error('item insert returned no id');
  itemIds.push(itemId);
  return itemId;
};

const sync = (itemId: string, owner: string, state: Record<string, unknown>) =>
  db.transaction((tx) =>
    syncProfileContacts(tx, {
      itemId,
      itemNetwork: NETWORK,
      itemDomain: DOMAIN,
      ownerAccountId: owner,
      state,
      actor: `account:${owner}`,
    }),
  );

const linksOf = (itemId: string) =>
  db
    .select({ contactId: profile_contact.contactId, role: profile_contact.role })
    .from(profile_contact)
    .where(eq(profile_contact.itemId, itemId));

const contactByPhone = async (phone: string) => {
  const [row] = await db.select().from(contact).where(eq(contact.phoneHash, phoneLookupHash(phone)));
  return row ?? null;
};

const contactByEmail = async (email: string) => {
  const [row] = await db.select().from(contact).where(eq(contact.emailHash, emailLookupHash(email)));
  return row ?? null;
};

const track = (phone?: string, email?: string) => {
  if (phone) contactHashes.push(phoneLookupHash(phone));
  if (email) contactHashes.push(emailLookupHash(email));
};

describeIf('profile contacts (integration)', () => {
  beforeAll(async () => {
    await ensureItemPartition(db, NETWORK, DOMAIN);
  });

  afterAll(async () => {
    if (itemIds.length > 0) {
      await db.execute(sql`DELETE FROM items WHERE item_network = ${NETWORK} AND item_id IN ${sql.raw(
        `(${itemIds.map((id) => `'${id}'`).join(',')})`,
      )}`);
    }
    for (const id of accountIds) await deleteAccount(id);
    if (contactHashes.length > 0) {
      await db.delete(contact).where(inArray(contact.phoneHash, contactHashes));
      await db.delete(contact).where(inArray(contact.emailHash, contactHashes));
    }
  });

  it('first sync creates the contact and the link; the same state again is a no-op', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    const phone = freshPhone();
    const email = `hm-${run}-1@example.com`;
    track(phone, email);

    expect(await sync(itemId, owner, { title: 'Cook', hmPhone: phone, hmEmail: email })).toEqual({
      added: 1,
      removed: 0,
      orphansDeleted: 0,
    });
    const created = await contactByPhone(phone);
    expect(created).not.toBeNull();
    expect(created?.emailHash).toBe(emailLookupHash(email));
    expect(created?.createdBy).toBe(`account:${owner}`);
    expect(await linksOf(itemId)).toEqual([{ contactId: created?.id, role: 'hiring_manager' }]);

    expect(await sync(itemId, owner, { title: 'Cook', hmPhone: phone, hmEmail: email })).toEqual({
      added: 0,
      removed: 0,
      orphansDeleted: 0,
    });
  });

  it('a changed phone removes the old link, deletes the orphan contact and adds the new one', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    const oldPhone = freshPhone();
    const newPhone = freshPhone();
    track(oldPhone);
    track(newPhone);

    await sync(itemId, owner, { hmPhone: oldPhone });
    const oldContact = await contactByPhone(oldPhone);
    expect(oldContact).not.toBeNull();

    expect(await sync(itemId, owner, { hmPhone: newPhone })).toEqual({ added: 1, removed: 1, orphansDeleted: 1 });
    expect(await contactByPhone(oldPhone)).toBeNull();
    const newContact = await contactByPhone(newPhone);
    expect(await linksOf(itemId)).toEqual([{ contactId: newContact?.id, role: 'hiring_manager' }]);
  });

  it('clearing the named field removes the link and its orphan', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    const phone = freshPhone();
    track(phone);

    await sync(itemId, owner, { hmPhone: phone });
    expect(await sync(itemId, owner, { hmPhone: '' })).toEqual({ added: 0, removed: 1, orphansDeleted: 1 });
    expect(await linksOf(itemId)).toEqual([]);
    expect(await contactByPhone(phone)).toBeNull();
  });

  it('never deletes a contact an account uses, and reuses it by phone hash', async () => {
    const accountPhone = freshPhone();
    track(accountPhone);
    await seedOwner(accountPhone);
    const accountContact = await contactByPhone(accountPhone);

    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    expect(await sync(itemId, owner, { hmPhone: accountPhone })).toEqual({ added: 1, removed: 0, orphansDeleted: 0 });
    expect(await linksOf(itemId)).toEqual([{ contactId: accountContact?.id, role: 'hiring_manager' }]);

    expect(await sync(itemId, owner, {})).toEqual({ added: 0, removed: 1, orphansDeleted: 0 });
    expect((await contactByPhone(accountPhone))?.id).toBe(accountContact?.id);
  });

  it("does not link the owner's own phone and creates no second contact for it", async () => {
    const ownerPhone = freshPhone();
    track(ownerPhone);
    const owner = await seedOwner(ownerPhone);
    const itemId = await insertItem(owner);

    expect(await sync(itemId, owner, { hmPhone: ownerPhone })).toEqual({ added: 0, removed: 0, orphansDeleted: 0 });
    expect(await linksOf(itemId)).toEqual([]);
    const [{ count } = { count: -1 }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(contact)
      .where(eq(contact.phoneHash, phoneLookupHash(ownerPhone)));
    expect(count).toBe(1);
  });

  it('a contact linked from two profiles survives one removal; the second removal deletes it', async () => {
    const owner = await seedOwner();
    const first = await insertItem(owner);
    const second = await insertItem(owner);
    const phone = freshPhone();
    track(phone);

    await sync(first, owner, { hmPhone: phone });
    await sync(second, owner, { hmPhone: phone });
    const shared = await contactByPhone(phone);
    expect((await linksOf(second))[0]?.contactId).toBe(shared?.id);

    expect(await db.transaction((tx) => removeProfileContacts(tx, first))).toEqual({ removed: 1, orphansDeleted: 0 });
    expect((await contactByPhone(phone))?.id).toBe(shared?.id);

    expect(await db.transaction((tx) => removeProfileContacts(tx, second))).toEqual({ removed: 1, orphansDeleted: 1 });
    expect(await contactByPhone(phone)).toBeNull();
    expect(await linksOf(first)).toEqual([]);
    expect(await linksOf(second)).toEqual([]);
  });

  it('a contact being linked by an open transaction is not deleted as an orphan', async () => {
    const owner = await seedOwner();
    const first = await insertItem(owner);
    const second = await insertItem(owner);
    const phone = freshPhone();
    track(phone);
    await sync(first, owner, { hmPhone: phone });

    let linked!: () => void;
    const linkedSignal = new Promise<void>((resolve) => (linked = resolve));
    let release!: () => void;
    const releaseSignal = new Promise<void>((resolve) => (release = resolve));
    // Links `second` to the same contact and holds the transaction open.
    const linker = db.transaction(async (tx) => {
      const result = await syncProfileContacts(tx, {
        itemId: second,
        itemNetwork: NETWORK,
        itemDomain: DOMAIN,
        ownerAccountId: owner,
        state: { hmPhone: phone },
        actor: `account:${owner}`,
      });
      linked();
      await releaseSignal;
      return result;
    });
    await linkedSignal;

    // Blocks on the contact row lock until the linker commits, then sees its link.
    const remover = db.transaction((tx) => removeProfileContacts(tx, first));
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();

    expect(await linker).toEqual({ added: 1, removed: 0, orphansDeleted: 0 });
    expect(await remover).toEqual({ removed: 1, orphansDeleted: 0 });
    expect(await contactByPhone(phone)).not.toBeNull();
    expect(await linksOf(second)).toHaveLength(1);
  });

  it('removeProfileContacts on a profile with no links is a no-op', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    expect(await db.transaction((tx) => removeProfileContacts(tx, itemId))).toEqual({ removed: 0, orphansDeleted: 0 });
  });

  it('an email held by another contact is not copied onto a new contact', async () => {
    const heldEmail = `held-${run}@example.com`;
    track(undefined, heldEmail);
    await seedOwner(null, heldEmail);
    const holder = await contactByEmail(heldEmail);

    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    const phone = freshPhone();
    track(phone);

    expect(await sync(itemId, owner, { hmPhone: phone, hmEmail: heldEmail })).toEqual({
      added: 1,
      removed: 0,
      orphansDeleted: 0,
    });
    const created = await contactByPhone(phone);
    expect(created?.id).not.toBe(holder?.id);
    expect(created?.emailHash).toBeNull();
    expect((await contactByEmail(heldEmail))?.id).toBe(holder?.id);
  });

  it('an email-only named contact reuses the contact found by email hash', async () => {
    const heldEmail = `reuse-${run}@example.com`;
    track(undefined, heldEmail);
    await seedOwner(null, heldEmail);
    const holder = await contactByEmail(heldEmail);

    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    expect(await sync(itemId, owner, { hmEmail: heldEmail.toUpperCase() })).toEqual({
      added: 1,
      removed: 0,
      orphansDeleted: 0,
    });
    expect(await linksOf(itemId)).toEqual([{ contactId: holder?.id, role: 'hiring_manager' }]);
  });

  it('deleting the profile row removes its links (ON DELETE CASCADE)', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    const phone = freshPhone();
    track(phone);
    await sync(itemId, owner, { hmPhone: phone });

    await db.execute(sql`DELETE FROM items WHERE item_network = ${NETWORK} AND item_domain = ${DOMAIN} AND item_id = ${itemId}`);
    expect(await linksOf(itemId)).toEqual([]);
  });

  it('a domain without named_contacts writes nothing', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    const result = await db.transaction((tx) =>
      syncProfileContacts(tx, {
        itemId,
        itemNetwork: NETWORK,
        itemDomain: 'seeker',
        ownerAccountId: owner,
        state: { hmPhone: freshPhone() },
        actor: `account:${owner}`,
      }),
    );
    expect(result).toEqual({ added: 0, removed: 0, orphansDeleted: 0 });
    expect(await linksOf(itemId)).toEqual([]);
  });
});

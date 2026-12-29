/**
 * `syncProfileContacts` / `removeProfileContacts` against Postgres (#1047).
 *
 *   pnpm --filter api test:integration src/services/items/__tests__/profile_contacts.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, profile_contact, user_identities, users } from '@api/db/postgres/schema';
import { childLabelHash, emailLookupHash, phoneLookupHash } from '@dpg/auth';
import { ensureItemPartition } from '@dpg/database';
import { parseNetworkConfigDocument } from '@dpg/schemas';
import * as auth from '@dpg/auth';
import { createAccount, deleteAccount, findAccountById, updateContact } from '@/services/accounts/account_store';
import { insertLocalUser } from '@/services/auth/user_writer';
import { addSubjectContact, removeProfileContacts, syncProfileContacts } from '../profile_contacts';

const NETWORK = 'pc_test_net';
const DOMAIN = 'provider';
const ITEM_TYPE = 'job_1.0';

vi.mock('@dpg/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dpg/auth')>();
  return { ...actual, decryptPiiBlob: vi.fn(actual.decryptPiiBlob) };
});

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

const must = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new Error('expected a row');
  return value;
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

    expect(await sync(itemId, owner, { title: 'Cook', hmPhone: phone, hmEmail: email })).toMatchObject({
      added: 1,
      removed: 0,
      orphansDeleted: 0, skipped: 0 });
    const created = await contactByPhone(phone);
    expect(created).not.toBeNull();
    expect(created?.emailHash).toBe(emailLookupHash(email));
    expect(created?.createdBy).toBe(`account:${owner}`);
    expect(await linksOf(itemId)).toEqual([{ contactId: created?.id, role: 'hiring_manager' }]);

    expect(await sync(itemId, owner, { title: 'Cook', hmPhone: phone, hmEmail: email })).toMatchObject({
      added: 0,
      removed: 0,
      orphansDeleted: 0, skipped: 0 });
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

    expect(await sync(itemId, owner, { hmPhone: newPhone })).toMatchObject({ added: 1, removed: 1, orphansDeleted: 1, skipped: 0 });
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
    expect(await sync(itemId, owner, { hmPhone: '' })).toMatchObject({ added: 0, removed: 1, orphansDeleted: 1, skipped: 0 });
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
    expect(await sync(itemId, owner, { hmPhone: accountPhone })).toMatchObject({ added: 1, removed: 0, orphansDeleted: 0, skipped: 0 });
    expect(await linksOf(itemId)).toEqual([{ contactId: accountContact?.id, role: 'hiring_manager' }]);

    expect(await sync(itemId, owner, {})).toMatchObject({ added: 0, removed: 1, orphansDeleted: 0, skipped: 0 });
    expect((await contactByPhone(accountPhone))?.id).toBe(accountContact?.id);
  });

  it('an email that already has an account links that account, with an unknown phone left on the profile only', async () => {
    const email = `hm-${run}-a@example.com`;
    const phone = freshPhone();
    track(phone, email);
    const manager = await seedOwner(null, email);
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    const result = await sync(itemId, owner, { hmPhone: phone, hmEmail: email });
    expect(result).toMatchObject({ added: 1, mismatchedRoles: [] });
    expect(await linksOf(itemId)).toEqual([
      { contactId: must(await findAccountById(manager)).contactId, role: 'hiring_manager' },
    ]);
    expect(await contactByPhone(phone)).toBeNull();
  });

  it('a phone and an email of one account link it once', async () => {
    const email = `hm-${run}-b@example.com`;
    const phone = freshPhone();
    track(phone, email);
    const manager = await seedOwner(phone, email);
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    expect(await sync(itemId, owner, { hmPhone: phone, hmEmail: email })).toMatchObject({ added: 1, mismatchedRoles: [] });
    expect(await linksOf(itemId)).toEqual([
      { contactId: must(await findAccountById(manager)).contactId, role: 'hiring_manager' },
    ]);
  });

  it('a phone and an email of two accounts link neither, and end the access a link gave', async () => {
    const email = `hm-${run}-c@example.com`;
    const phone = freshPhone();
    track(phone, email);
    await seedOwner(phone);
    await seedOwner(null, email);
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    await sync(itemId, owner, { hmPhone: phone });
    expect(await linksOf(itemId)).toHaveLength(1);

    const result = await sync(itemId, owner, { hmPhone: phone, hmEmail: email });
    expect(result).toMatchObject({ added: 0, removed: 1, addedLinks: [], mismatchedRoles: ['hiring_manager'] });
    expect(await linksOf(itemId)).toEqual([]);
  });

  it("the owner's own phone with someone else's email is a mismatch, not the owner", async () => {
    const email = `hm-${run}-d@example.com`;
    const phone = freshPhone();
    track(phone, email);
    const owner = await seedOwner(phone);
    await seedOwner(null, email);
    const itemId = await insertItem(owner);
    expect(await sync(itemId, owner, { hmPhone: phone, hmEmail: email })).toMatchObject({
      added: 0,
      mismatchedRoles: ['hiring_manager'],
    });
    expect(await linksOf(itemId)).toEqual([]);
  });

  it("does not link the owner's own phone and creates no second contact for it", async () => {
    const ownerPhone = freshPhone();
    track(ownerPhone);
    const owner = await seedOwner(ownerPhone);
    const itemId = await insertItem(owner);

    expect(await sync(itemId, owner, { hmPhone: ownerPhone })).toMatchObject({ added: 0, removed: 0, orphansDeleted: 0, skipped: 0 });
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

    expect(await linker).toMatchObject({ added: 1, removed: 0, orphansDeleted: 0, skipped: 0 });
    expect(await remover).toEqual({ removed: 1, orphansDeleted: 0 });
    expect(await contactByPhone(phone)).not.toBeNull();
    expect(await linksOf(second)).toHaveLength(1);
  });

  it('removeProfileContacts on a profile with no links is a no-op', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    expect(await db.transaction((tx) => removeProfileContacts(tx, itemId))).toEqual({ removed: 0, orphansDeleted: 0 });
  });

  it('an email held by a contact with no account is not copied onto a new contact', async () => {
    const heldEmail = `held-${run}@example.com`;
    track(undefined, heldEmail);
    const owner = await seedOwner();
    // Held by a contact with no account: another profile names it.
    await sync(await insertItem(owner), owner, { hmEmail: heldEmail });
    const holder = await contactByEmail(heldEmail);
    expect(holder).not.toBeNull();

    const itemId = await insertItem(owner);
    const phone = freshPhone();
    track(phone);

    expect(await sync(itemId, owner, { hmPhone: phone, hmEmail: heldEmail })).toMatchObject({
      added: 1,
      removed: 0,
      orphansDeleted: 0, skipped: 0 });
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
    expect(await sync(itemId, owner, { hmEmail: heldEmail.toUpperCase() })).toMatchObject({
      added: 1,
      removed: 0,
      orphansDeleted: 0, skipped: 0 });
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

  it('counts named values that do not normalise as skipped', async () => {
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    expect(await sync(itemId, owner, { hmPhone: '12345', hmEmail: 'not-an-email' })).toMatchObject({
      added: 0,
      removed: 0,
      orphansDeleted: 0,
      skipped: 2,
    });
    expect(await linksOf(itemId)).toEqual([]);
  });

  it("does not link the owner's own email, whatever its case, and does not count it as skipped", async () => {
    const ownerEmail = `owner-case-${run}@example.com`;
    track(undefined, ownerEmail);
    const owner = await seedOwner(null, ownerEmail);
    const itemId = await insertItem(owner);
    expect(await sync(itemId, owner, { hmEmail: ownerEmail.toUpperCase(), hmPhone: freshPhone() })).toMatchObject({
      added: 0,
      removed: 0,
      orphansDeleted: 0,
      skipped: 0,
    });
    expect(await linksOf(itemId)).toEqual([]);
  });

  it('compares the owner without decrypting anything', async () => {
    const ownerPhone = freshPhone();
    track(ownerPhone);
    const owner = await seedOwner(ownerPhone);
    const itemId = await insertItem(owner);
    const named = freshPhone();
    track(named);
    const decrypt = vi.mocked(auth.decryptPiiBlob);
    decrypt.mockClear();
    await sync(itemId, owner, { hmPhone: ownerPhone });
    await sync(itemId, owner, { hmPhone: named });
    await sync(itemId, owner, {});
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('deleteAccount keeps a contact that a profile still names, and the link with it', async () => {
    const phone = freshPhone();
    track(phone);
    const named = await seedOwner(phone);
    const namedContact = await contactByPhone(phone);
    const owner = await seedOwner();
    const itemId = await insertItem(owner);
    await sync(itemId, owner, { hmPhone: phone });

    await deleteAccount(named);
    expect(await findAccountById(named)).toBeNull();
    expect((await contactByPhone(phone))?.id).toBe(namedContact?.id);
    expect(await linksOf(itemId)).toEqual([{ contactId: namedContact?.id, role: 'hiring_manager' }]);

    expect(await db.transaction((tx) => removeProfileContacts(tx, itemId))).toEqual({ removed: 1, orphansDeleted: 1 });
    expect(await contactByPhone(phone)).toBeNull();
  });

  describe('accounts for a person already named on a profile', () => {
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;

    const accountContactId = async (id: string): Promise<string | null> => {
      const [row] = await db.select({ contactId: users.contactId }).from(users).where(eq(users.id, id));
      return row?.contactId ?? null;
    };

    const nameOnProfile = async (state: Record<string, unknown>) => {
      const owner = await seedOwner();
      const itemId = await insertItem(owner);
      await sync(itemId, owner, state);
      return itemId;
    };

    it('admin onboarding creates the account on the named contact and keeps its links', async () => {
      const phone = freshPhone();
      const namedEmail = `named-${run}-a@example.com`;
      const ownEmail = `own-${run}-a@example.com`;
      track(phone, namedEmail);
      track(undefined, ownEmail);
      const itemId = await nameOnProfile({ hmPhone: phone, hmEmail: namedEmail });
      const named = await contactByPhone(phone);

      const id = randomUUID();
      const result = await insertLocalUser(
        {
          id,
          name: 'Hiring Manager',
          email: ownEmail,
          emailVerified: false,
          phoneNumber: phone,
          phoneNumberVerified: false,
          actor: 'service:aggregator-dpg',
        },
        log,
      );
      expect(result).toEqual({ ok: true, created: true, id });
      accountIds.push(id);
      expect(await accountContactId(id)).toBe(named?.id);
      expect(await linksOf(itemId)).toEqual([{ contactId: named?.id, role: 'hiring_manager' }]);
      // An unverified email does not overwrite the one already on the contact.
      expect((await contactByEmail(namedEmail))?.id).toBe(named?.id);
      expect(await contactByEmail(ownEmail)).toBeNull();
    });

    it('self sign-up by email creates the account on the contact named by that email', async () => {
      const email = `named-${run}-b@example.com`;
      track(undefined, email);
      const itemId = await nameOnProfile({ hmEmail: email });
      const named = await contactByEmail(email);

      const id = randomUUID();
      const result = await insertLocalUser(
        {
          id,
          name: 'Self',
          email: email.toUpperCase(),
          emailVerified: true,
          phoneNumber: null,
          phoneNumberVerified: false,
          actor: `account:${id}`,
        },
        log,
      );
      expect(result).toEqual({ ok: true, created: true, id });
      accountIds.push(id);
      expect(await accountContactId(id)).toBe(named?.id);
      expect((await contactByEmail(email))?.emailVerifiedAt).not.toBeNull();
      expect(await linksOf(itemId)).toEqual([{ contactId: named?.id, role: 'hiring_manager' }]);
    });

    it('a verified phone on one named contact and a verified email on another merge into one contact', async () => {
      const phone = freshPhone();
      const email = `named-${run}-c@example.com`;
      track(phone, email);
      const byPhone = await nameOnProfile({ hmPhone: phone });
      const byEmail = await nameOnProfile({ hmEmail: email });
      const phoneContact = await contactByPhone(phone);

      const result = await createAccount({
        id: randomUUID(),
        accountType: 'participant',
        subject: `sub-${randomUUID()}`,
        name: 'merged',
        email,
        emailVerified: true,
        phone,
        phoneVerified: true,
        actor: 'service:integration-test',
      });
      expect(result.ok).toBe(true);
      if (result.ok) accountIds.push(result.id);
      expect((await contactByEmail(email))?.id).toBe(phoneContact?.id);
      expect(await linksOf(byPhone)).toEqual([{ contactId: phoneContact?.id, role: 'hiring_manager' }]);
      expect(await linksOf(byEmail)).toEqual([{ contactId: phoneContact?.id, role: 'hiring_manager' }]);
    });

    it('a phone that already has an account is still a conflict', async () => {
      const phone = freshPhone();
      track(phone);
      await seedOwner(phone);
      const result = await createAccount({
        id: randomUUID(),
        accountType: 'participant',
        subject: `sub-${randomUUID()}`,
        name: 'dupe',
        email: null,
        emailVerified: false,
        phone,
        phoneVerified: false,
        actor: 'service:integration-test',
      });
      expect(result).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
    });

    it('a contact change onto a verified named-only phone merges the links and leaves one contact', async () => {
      const ownPhone = freshPhone();
      const namedPhone = freshPhone();
      track(ownPhone);
      track(namedPhone);
      const account = await seedOwner(ownPhone);
      const ownContact = must(await contactByPhone(ownPhone));

      // One profile names both the account's phone and the named phone under
      // the same role; after the merge that is a duplicate and is dropped.
      const owner = await seedOwner();
      const both = await insertItem(owner);
      await db.insert(profile_contact).values({
        itemId: both,
        itemNetwork: NETWORK,
        itemDomain: DOMAIN,
        itemType: ITEM_TYPE,
        contactId: ownContact.id,
        role: 'hiring_manager',
        createdBy: 'service:integration-test',
      });
      await sync(both, owner, { hmPhone: ownPhone });
      const onlyNamed = await nameOnProfile({ hmPhone: namedPhone });
      const namedContact = must(await contactByPhone(namedPhone));
      await db.insert(profile_contact).values({
        itemId: both,
        itemNetwork: NETWORK,
        itemDomain: DOMAIN,
        itemType: ITEM_TYPE,
        contactId: namedContact.id,
        role: 'hiring_manager',
        createdBy: 'service:integration-test',
      });

      expect(
        await updateContact(account, { phone: namedPhone, phoneVerified: true }, `account:${account}`),
      ).toEqual({ ok: true });
      const [{ count } = { count: -1 }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(contact)
        .where(inArray(contact.id, [ownContact.id, namedContact.id]));
      expect(count).toBe(1);
      expect((await contactByPhone(namedPhone))?.id).toBe(ownContact?.id);
      expect(await contactByPhone(ownPhone)).toBeNull();
      expect(await linksOf(onlyNamed)).toEqual([{ contactId: ownContact?.id, role: 'hiring_manager' }]);
      expect(await linksOf(both)).toEqual([{ contactId: ownContact?.id, role: 'hiring_manager' }]);
    });

    const newParticipant = (over: { phone: string | null; email: string | null; phoneVerified: boolean; emailVerified: boolean }) =>
      createAccount({
        id: randomUUID(),
        accountType: 'participant',
        subject: `sub-${randomUUID()}`,
        name: 'new',
        actor: 'service:integration-test',
        ...over,
      }).then((r) => {
        if (r.ok) accountIds.push(r.id);
        return r;
      });

    it("an unverified email of someone else's named contact, with an own new phone, does not pull that contact or its links", async () => {
      const victimEmail = `victim-${run}-1@example.com`;
      const ownPhone = freshPhone();
      track(ownPhone, victimEmail);
      const victimItem = await nameOnProfile({ hmEmail: victimEmail });
      const victim = must(await contactByEmail(victimEmail));

      const result = await newParticipant({ phone: ownPhone, email: victimEmail, phoneVerified: true, emailVerified: false });
      expect(result).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
      expect(await contactByEmail(victimEmail)).toMatchObject({ id: victim.id, phoneHash: null });
      expect(await contactByPhone(ownPhone)).toBeNull();
      expect(await linksOf(victimItem)).toEqual([{ contactId: victim.id, role: 'hiring_manager' }]);
    });

    it('an unverified email held by a second named contact is not merged into the phone holder', async () => {
      const phone = freshPhone();
      const victimEmail = `victim-${run}-2@example.com`;
      track(phone, victimEmail);
      const byPhone = await nameOnProfile({ hmPhone: phone });
      const victimItem = await nameOnProfile({ hmEmail: victimEmail });
      const phoneContact = must(await contactByPhone(phone));
      const victim = must(await contactByEmail(victimEmail));

      const result = await newParticipant({ phone, email: victimEmail, phoneVerified: true, emailVerified: false });
      expect(result).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
      expect((await contactByEmail(victimEmail))?.id).toBe(victim.id);
      expect(await linksOf(victimItem)).toEqual([{ contactId: victim.id, role: 'hiring_manager' }]);
      expect(await linksOf(byPhone)).toEqual([{ contactId: phoneContact.id, role: 'hiring_manager' }]);
    });

    it('a verified email held by a second named contact still needs a verified phone to merge', async () => {
      const phone = freshPhone();
      const email = `victim-${run}-3@example.com`;
      track(phone, email);
      await nameOnProfile({ hmPhone: phone });
      const victimItem = await nameOnProfile({ hmEmail: email });
      const victim = must(await contactByEmail(email));

      const result = await newParticipant({ phone, email, phoneVerified: false, emailVerified: true });
      expect(result).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
      expect(await linksOf(victimItem)).toEqual([{ contactId: victim.id, role: 'hiring_manager' }]);
    });

    it('a verified own phone plus a verified email held by a named contact without a phone reuses that contact', async () => {
      const phone = freshPhone();
      const email = `named-${run}-d@example.com`;
      track(phone, email);
      const itemId = await nameOnProfile({ hmEmail: email });
      const named = must(await contactByEmail(email));

      const result = await newParticipant({ phone, email, phoneVerified: false, emailVerified: true });
      expect(result.ok).toBe(true);
      expect((await contactByPhone(phone))?.id).toBe(named.id);
      expect(await linksOf(itemId)).toEqual([{ contactId: named.id, role: 'hiring_manager' }]);
    });

    // A contact kept after its account was deleted still carries that account's
    // verified_at; it proves the earlier owner, not the caller.
    const keptAfterAccountDelete = async (phone: string | null, email: string | null, state: Record<string, unknown>) => {
      const earlier = await seedOwner(phone, email);
      const itemId = await nameOnProfile(state);
      await deleteAccount(earlier);
      return itemId;
    };

    it('stored verified_at on kept contacts does not let an unverified claimant merge them', async () => {
      const phone = freshPhone();
      const email = `kept-${run}-1@example.com`;
      track(phone, email);
      const byPhoneItem = await keptAfterAccountDelete(phone, null, { hmPhone: phone });
      const byEmailItem = await keptAfterAccountDelete(null, email, { hmEmail: email });
      const phoneContact = must(await contactByPhone(phone));
      const emailContact = must(await contactByEmail(email));
      expect(phoneContact.phoneVerifiedAt).not.toBeNull();
      expect(emailContact.emailVerifiedAt).not.toBeNull();

      const result = await newParticipant({ phone, email, phoneVerified: false, emailVerified: false });
      expect(result).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
      expect((await contactByEmail(email))?.id).toBe(emailContact.id);
      expect(await linksOf(byPhoneItem)).toEqual([{ contactId: phoneContact.id, role: 'hiring_manager' }]);
      expect(await linksOf(byEmailItem)).toEqual([{ contactId: emailContact.id, role: 'hiring_manager' }]);
    });

    it('stored email verified_at on a kept contact does not let an unverified email claim it with a new phone', async () => {
      const ownPhone = freshPhone();
      const email = `kept-${run}-2@example.com`;
      track(ownPhone, email);
      const itemId = await keptAfterAccountDelete(null, email, { hmEmail: email });
      const kept = must(await contactByEmail(email));
      expect(kept.emailVerifiedAt).not.toBeNull();

      const result = await newParticipant({ phone: ownPhone, email, phoneVerified: true, emailVerified: false });
      expect(result).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
      expect(await contactByEmail(email)).toMatchObject({ id: kept.id, phoneHash: null });
      expect(await linksOf(itemId)).toEqual([{ contactId: kept.id, role: 'hiring_manager' }]);
    });

    it('a reused phone holder keeps its email unless the new email is verified', async () => {
      const first = freshPhone();
      const second = freshPhone();
      const namedA = `named-${run}-e@example.com`;
      const namedB = `named-${run}-f@example.com`;
      const ownA = `own-${run}-e@example.com`;
      const ownB = `own-${run}-f@example.com`;
      track(first, namedA);
      track(second, namedB);
      track(undefined, ownA);
      track(undefined, ownB);
      await nameOnProfile({ hmPhone: first, hmEmail: namedA });
      await nameOnProfile({ hmPhone: second, hmEmail: namedB });
      const a = must(await contactByPhone(first));
      const b = must(await contactByPhone(second));

      expect((await newParticipant({ phone: first, email: ownA, phoneVerified: false, emailVerified: false })).ok).toBe(true);
      expect((await contactByEmail(namedA))?.id).toBe(a.id);
      expect(await contactByEmail(ownA)).toBeNull();

      expect((await newParticipant({ phone: second, email: ownB, phoneVerified: false, emailVerified: true })).ok).toBe(true);
      expect((await contactByEmail(ownB))?.id).toBe(b.id);
      expect(await contactByEmail(namedB)).toBeNull();
    });

    it('a contact change onto an unverified named-only phone is a conflict and moves nothing', async () => {
      const ownPhone = freshPhone();
      const namedPhone = freshPhone();
      track(ownPhone);
      track(namedPhone);
      const account = await seedOwner(ownPhone);
      const itemId = await nameOnProfile({ hmPhone: namedPhone });
      const named = must(await contactByPhone(namedPhone));

      expect(await updateContact(account, { phone: namedPhone }, `account:${account}`)).toMatchObject({
        ok: false,
        code: 'IDENTITY_CONFLICT',
      });
      expect((await contactByPhone(namedPhone))?.id).toBe(named.id);
      expect(await contactByPhone(ownPhone)).not.toBeNull();
      expect(await linksOf(itemId)).toEqual([{ contactId: named.id, role: 'hiring_manager' }]);
    });

    it('a contact change onto a phone another account holds is still a conflict', async () => {
      const mine = freshPhone();
      const theirs = freshPhone();
      track(mine);
      track(theirs);
      const account = await seedOwner(mine);
      await seedOwner(theirs);
      expect(await updateContact(account, { phone: theirs }, `account:${account}`)).toMatchObject({
        ok: false,
        code: 'IDENTITY_CONFLICT',
      });
    });
  });

  describe('subject link (#1095)', () => {
    const addSubject = (
      itemId: string,
      owner: string,
      value: { phone?: string; email?: string },
      subjectIdentityId?: string,
    ) =>
      db.transaction((tx) =>
        addSubjectContact(tx, {
          itemId,
          itemNetwork: NETWORK,
          itemDomain: DOMAIN,
          itemType: ITEM_TYPE,
          value,
          subjectIdentityId,
          actor: `account:${owner}`,
        }),
      );

    it('records the child identity on the subject link, and a sync leaves it untouched', async () => {
      const ownerPhone = freshPhone();
      track(ownerPhone);
      const owner = await seedOwner(ownerPhone);
      const ownerContact = must(await findAccountById(owner)).contactId;
      const [child] = await db
        .insert(user_identities)
        .values({
          provider: 'keycloak',
          subject: `sub-${owner}`,
          userId: owner,
          role: 'child',
          subjectContactId: ownerContact,
          labelEnc: 'enc',
          labelHash: childLabelHash('Asha'),
          createdBy: 'service:integration-test',
        })
        .returning();
      const itemId = await insertItem(owner);
      const hmPhone = freshPhone();
      track(hmPhone);

      await addSubject(itemId, owner, { phone: ownerPhone }, child?.id);
      await sync(itemId, owner, { hmPhone });
      await sync(itemId, owner, {});

      const rows = await db
        .select({ role: profile_contact.role, subjectIdentityId: profile_contact.subjectIdentityId })
        .from(profile_contact)
        .where(eq(profile_contact.itemId, itemId));
      expect(rows).toEqual([{ role: 'subject', subjectIdentityId: child?.id }]);
    });

    it('survives a sync, which only manages named-contact roles', async () => {
      const owner = await seedOwner();
      const itemId = await insertItem(owner);
      const childPhone = freshPhone();
      const hmPhone = freshPhone();
      track(childPhone);
      track(hmPhone);

      await addSubject(itemId, owner, { phone: childPhone });
      const child = must(await contactByPhone(childPhone));

      expect(await sync(itemId, owner, { hmPhone })).toMatchObject({ added: 1, removed: 0, orphansDeleted: 0, skipped: 0 });
      expect(await sync(itemId, owner, {})).toMatchObject({ added: 0, removed: 1, orphansDeleted: 1, skipped: 0 });
      expect(await linksOf(itemId)).toEqual([{ contactId: child.id, role: 'subject' }]);
    });

    it("a minor sharing the guardian's phone points at the guardian's contact; no second contact", async () => {
      const ownerPhone = freshPhone();
      track(ownerPhone);
      const owner = await seedOwner(ownerPhone);
      const ownerContact = must(await findAccountById(owner)).contactId;
      const itemId = await insertItem(owner);

      await addSubject(itemId, owner, { phone: ownerPhone });

      expect(await linksOf(itemId)).toEqual([{ contactId: ownerContact, role: 'subject' }]);
      const holders = await db.select({ id: contact.id }).from(contact).where(eq(contact.phoneHash, phoneLookupHash(ownerPhone)));
      expect(holders).toHaveLength(1);
    });

    it('removeProfileContacts removes the subject link and its orphan contact', async () => {
      const owner = await seedOwner();
      const itemId = await insertItem(owner);
      const childPhone = freshPhone();
      track(childPhone);
      await addSubject(itemId, owner, { phone: childPhone });

      expect(await db.transaction((tx) => removeProfileContacts(tx, itemId))).toEqual({ removed: 1, orphansDeleted: 1 });
      expect(await contactByPhone(childPhone)).toBeNull();
    });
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
    expect(result).toMatchObject({ added: 0, removed: 0, orphansDeleted: 0, skipped: 0 });
    expect(await linksOf(itemId)).toEqual([]);
  });
});

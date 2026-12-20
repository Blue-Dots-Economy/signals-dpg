import { afterAll, describe, expect, it, vi } from 'vitest';
import { inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { contact, users } from '@api/db/postgres/schema';
import { uuidv7 } from '@api/db/postgres/uuidv7';
import { findAccountBySubject, readContact } from '@/services/accounts/account_store';
import { insertLocalUser, type LocalUserInsert } from '../user_writer';

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;

let n = 0;
const freshPhone = () => `+9198${String(Date.now() % 100000).padStart(5, '0')}${String(n++).padStart(3, '0')}`;
const createdIds: string[] = [];

const input = (over: Partial<LocalUserInsert> = {}): LocalUserInsert => ({
  id: uuidv7(),
  name: 'Asha Rao',
  email: null,
  emailVerified: false,
  phoneNumber: freshPhone(),
  phoneNumberVerified: false,
  actor: 'service:test',
  ...over,
});

afterAll(async () => {
  if (!createdIds.length) return;
  const rows = await db.select({ c: users.contactId }).from(users).where(inArray(users.id, createdIds));
  await db.delete(users).where(inArray(users.id, createdIds));
  const cids = rows.flatMap((r) => (r.c ? [r.c] : []));
  if (cids.length) await db.delete(contact).where(inArray(contact.id, cids));
});

describe('insertLocalUser (integration)', () => {
  it('creates the account, contact and identity with the given id', async () => {
    const i = input({ extra: { age: 30, domains: ['seeker'] } });
    const r = await insertLocalUser(i, log);
    expect(r).toEqual({ ok: true, created: true, id: i.id });
    createdIds.push(i.id);

    const account = await findAccountBySubject(i.id);
    expect(account?.id).toBe(i.id);
    expect(account?.accountType).toBe('participant');
    expect(account?.age).toBe(30);
    expect(account?.createdBy).toBe('service:test');
    expect(await readContact(i.id)).toMatchObject({ name: 'Asha Rao', phone: i.phoneNumber });
  });

  it('returns created:false with the existing account when the identity already exists', async () => {
    const i = input();
    const first = await insertLocalUser(i, log);
    createdIds.push(i.id);
    expect(first).toMatchObject({ ok: true, created: true });

    const second = await insertLocalUser(i, log);
    expect(second.ok).toBe(true);
    if (!second.ok || second.created) throw new Error('expected created:false');
    expect(second.id).toBe(i.id);
    expect(second.existing.id).toBe(i.id);
  });

  it('maps a phone or email held by another account to IDENTITY_CONFLICT', async () => {
    const holder = input({ email: `uw${Date.now()}@b.org` });
    expect((await insertLocalUser(holder, log)).ok).toBe(true);
    createdIds.push(holder.id);

    const samePhone = await insertLocalUser(input({ phoneNumber: holder.phoneNumber }), log);
    expect(samePhone).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
    const sameEmail = await insertLocalUser(input({ email: holder.email }), log);
    expect(sameEmail).toMatchObject({ ok: false, code: 'IDENTITY_CONFLICT' });
  });

  it('returns created:false when the account exists but its phone has changed since', async () => {
    const i = input();
    expect((await insertLocalUser(i, log)).ok).toBe(true);
    createdIds.push(i.id);

    const again = await insertLocalUser({ ...i, phoneNumber: freshPhone() }, log);
    expect(again).toMatchObject({ ok: true, created: false, id: i.id });
  });

  it('still refuses a non-UUID id', async () => {
    const r = await insertLocalUser(input({ id: 'usr_not-a-uuid' }), log);
    expect(r).toMatchObject({ ok: false, code: 'USER_WRITE_FAILED' });
  });
});

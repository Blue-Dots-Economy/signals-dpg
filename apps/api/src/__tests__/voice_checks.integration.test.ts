/**
 * The checks on `/api/v1/voice` (#1271) against real Postgres and Redis, on a
 * probe route that declares nothing but its rule. Keycloak is a stand-in for
 * the key only; `voice_key.test.ts` covers the exchange.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const BOT = `voice-${run}`;
const SHARED = `voice-shared-${run}`;
if (!/^https?:\/\//.test(process.env.API_DOMAIN ?? '')) process.env.API_DOMAIN = 'http://localhost';
process.env.VOICE_CLIENT_IDS = `${BOT},${SHARED}`;
process.env.KEYCLOAK_SERVICE_CLIENT_IDS = SHARED;
process.env.VOICE_NUMBERS_MAX_PER_HOUR = '3';

const asked = vi.hoisted(() => ({ client: '' }));
vi.mock('@/services/voice/voice_key', () => ({
  signInVoiceBot: async () => ({ ok: true, client_id: asked.client }),
}));

const { db } = await import('@api/db/postgres/drizzle_config');
const { profile_contact, users } = await import('@api/db/postgres/schema');
const { items, ensureItemPartition } = await import('@dpg/database');
const store = await import('@/services/accounts/account_store');
const { keycloakConfig } = await import('@/config');
const { registerRouteAccess } = await import('@/plugins/route_access');
const { auth_middleware } = await import('@api/plugins/auth/auth_middleware');

const NETWORK = 'blue_dot';
const DOMAIN = 'seeker';
const stamp = String(Date.now()).slice(-8);
const phones = { owner: `+9198${stamp}`, manager: `+9197${stamp}`, child: `+9196${stamp}`, minor: `+9195${stamp}`, stranger: `+9194${stamp}`, suspended: `+9192${stamp}` };
const birthYear = new Date().getUTCFullYear() - 12;
const accounts: string[] = [];
const itemIds: string[] = [];
let app: FastifyInstance;

const participant = async (phone: string, age: number | null) => {
  const id = randomUUID();
  const made = await store.createAccount({
    id,
    accountType: 'participant',
    subject: `sub-${id}`,
    name: `c1271-${id}`,
    email: null,
    emailVerified: false,
    phone,
    phoneVerified: true,
    actor: 'service:integration-test',
    account: age === null ? {} : { age },
  });
  if (!made.ok) throw new Error(`account seed failed: ${made.code}`);
  accounts.push(id);
  return id;
};

const profile = async (owner: string, fields: { subject_birth_year?: number; lifecycle_status?: 'live' | 'retired' } = {}) => {
  const item_id = randomUUID();
  await db.insert(items).values({
    item_network: NETWORK,
    item_domain: DOMAIN,
    item_type: 'profile_1.0',
    item_id,
    item_instance_url: 'http://localhost',
    item_schema_url: 'http://localhost/schema',
    item_state: {},
    item_locations: [],
    created_by: owner,
    lifecycle_status: 'live',
    ...fields,
  });
  itemIds.push(item_id);
  return item_id;
};

const name = async (itemId: string, phone: string, role: string) => {
  const contactId = await db.transaction((tx) => store.findOrCreateContact(tx, { phone }, 'service:integration-test'));
  await db.insert(profile_contact).values({
    itemId,
    itemNetwork: NETWORK,
    itemDomain: DOMAIN,
    itemType: 'profile_1.0',
    contactId,
    role,
    createdBy: 'service:integration-test',
  });
};

const read = async (itemId: string, phone: string, client = `${BOT}-${randomUUID()}`) => {
  asked.client = client;
  const res = await app.inject({ url: `/api/v1/voice/probe/${itemId}`, headers: { 'x-caller-phone': phone } });
  return { status: res.statusCode, body: res.json() };
};

describeIf('voice checks (integration)', () => {
  let owned = '';
  let ownerId = '';

  beforeAll(async () => {
    await ensureItemPartition(db, NETWORK, DOMAIN);
    ownerId = await participant(phones.owner, 40);
    owned = await profile(ownerId);
    await name(owned, phones.manager, 'hiring_manager');
    app = Fastify();
    registerRouteAccess(app);
    app.get('/api/v1/voice/probe/:item_id', { config: { rbac: { access: 'voice' } } }, async (request) => ({
      ok: true,
      profile: request.voice_profile,
    }));
    app.get('/api/v1/other', { config: { rbac: { access: 'service' } }, preHandler: auth_middleware }, async () => 'reached');
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    if (itemIds.length > 0) {
      await db.delete(profile_contact).where(inArray(profile_contact.itemId, itemIds));
      await db.delete(items).where(inArray(items.item_id, itemIds));
    }
    for (const id of accounts) await store.deleteAccount(id);
  });

  it('reaches a profile the caller owns or is named on, and says which', async () => {
    expect((await read(owned, phones.owner)).body).toMatchObject({ ok: true, profile: { item_id: owned, relation: 'owner' } });
    // Named, with no account yet.
    expect((await read(owned, phones.manager)).body).toMatchObject({ ok: true, profile: { relation: 'contact' } });
  });

  it("answers someone else's, a minor's, a retired and a missing profile alike", async () => {
    const wards = await profile(ownerId, { subject_birth_year: birthYear });
    const retired = await profile(ownerId, { lifecycle_status: 'retired' });
    const answers = [
      await read(randomUUID(), phones.owner),
      await read('not-an-id', phones.owner),
      await read(owned, phones.stranger),
      await read(wards, phones.owner),
      await read(retired, phones.owner),
    ];
    expect(answers[0]).toMatchObject({ status: 200, body: { ok: false, code: 'ITEM_NOT_FOUND' } });
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it("does not reach a minor account's profile through a person named on it", async () => {
    const minorId = await participant(phones.minor, 16);
    const minors = await profile(minorId);
    await name(minors, phones.manager, 'hiring_manager');
    expect((await read(minors, phones.manager)).body).toMatchObject({ code: 'ITEM_NOT_FOUND' });
    expect((await read(minors, phones.minor)).body).toMatchObject({ code: 'U18_NOT_ALLOWED' });
  });

  it('refuses a child calling from their own number, which has no account', async () => {
    const wards = await profile(ownerId, { subject_birth_year: birthYear });
    await name(wards, phones.child, 'subject');
    expect((await read(owned, phones.child)).body).toMatchObject({ ok: false, code: 'U18_NOT_ALLOWED' });
  });

  it('refuses a suspended account, on its own profile too', async () => {
    const id = await participant(phones.suspended, 40);
    const theirs = await profile(id);
    expect((await read(theirs, phones.suspended)).body).toMatchObject({ ok: true });
    await db.update(users).set({ banned: true }).where(eq(users.id, id));
    expect((await read(theirs, phones.suspended)).body).toMatchObject({ ok: false, code: 'USER_BANNED' });
  });

  it('stops new numbers past the hourly limit, also when they arrive together', async () => {
    const client = `${BOT}-limit`;
    const numbers = Array.from({ length: 6 }, (_, i) => `+9193${String(Number(stamp) + i).padStart(8, '0').slice(-8)}`);
    const first = await Promise.all(numbers.map((phone) => read(owned, phone, client)));
    expect(first.filter((r) => r.status === 429)).toHaveLength(3);
    // A second try is refused too, and a number already in use goes on.
    const again = await Promise.all(numbers.map((phone) => read(owned, phone, client)));
    expect(again.map((r) => r.status)).toEqual(first.map((r) => r.status));
  });

  it('refuses a voice key on any other route, and keeps a client of those routes off voice', async () => {
    const res = await app.inject({ url: '/api/v1/other', headers: { 'x-api-key': `${BOT}.secret` } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'INVALID_API_KEY' });
    expect(keycloakConfig.voice_client_ids).toEqual([BOT]);
  });
});

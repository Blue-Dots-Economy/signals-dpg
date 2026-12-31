/**
 * The voice profile routes (#1273) against real Postgres and Redis. Keycloak
 * and signals-search are stand-ins.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, like } from 'drizzle-orm';
import type { SearchSignalsInput, SearchSignalsResult } from '@/services/signals_search_client';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const blueDot = (process.env.SERVED_DOMAINS ?? '').includes('blue_dot/provider');
const describeIf = pg_url && blueDot ? describe : describe.skip;

const BOT = `voice-${randomUUID().slice(0, 8)}`;
if (!/^https?:\/\//.test(process.env.API_DOMAIN ?? '')) process.env.API_DOMAIN = 'http://localhost';
process.env.VOICE_CLIENT_IDS = BOT;
process.env.NETWORK_CONFIG_LOCAL_FILE ??= '../../examples/schemas/blue_dot/network.json';
const searchSignals = vi.hoisted(() => vi.fn<(input: SearchSignalsInput) => Promise<SearchSignalsResult>>());
vi.mock('@/services/signals_search_client', async (original) => ({
  ...(await original<typeof import('@/services/signals_search_client')>()),
  searchSignals,
}));
vi.mock('@/services/voice/voice_key', () => ({ signInVoiceBot: async () => ({ ok: true, client_id: BOT }) }));
vi.mock('@/services/auth/participant_identity', () => ({ createParticipantKeycloakIdentity: async () => ({ ok: true }) }));

const { isolateSchemaCache } = await import('../routes/v1/__tests__/isolated_schema_cache');
const schemaCache = isolateSchemaCache('c1273-voice-profiles');
const { db } = await import('@api/db/postgres/drizzle_config');
const { profile_contact, consent_record, idempotency_key } = await import('@api/db/postgres/schema');
const { items } = await import('@dpg/database');
const store = await import('@/services/accounts/account_store');
const { registerRouteAccess } = await import('@/plugins/route_access');
const { deleteConsentRecords } = await import('@/services/consent/__tests__/consent_ledger_access');
const { default: voice_routes } = await import('../routes/v1/voice/voice_routes');

const NETWORK = 'blue_dot';
const ACTOR = `service:${BOT}`;
const stamp = String(Date.now()).slice(-6);
let next = 0;
const phoneAt = (n: number) => `+9198${stamp}${String(n).padStart(2, '0')}`;
const newPhone = () => phoneAt((next += 1));
let app: FastifyInstance;

const send = async (phone: string, path: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/voice/profiles${path}`,
    headers: { 'x-caller-phone': phone, ...headers },
    payload,
  });
  return { status: res.statusCode, text: res.body, body: res.json() };
};
const ok = async (...args: Parameters<typeof send>) => {
  const { status, text, body } = await send(...args);
  expect(status, text).toBe(200);
  expect(body.ok, text).toBe(true);
  return body.data;
};
const refusal = async (...args: Parameters<typeof send>) => {
  const { status, text, body } = await send(...args);
  expect(status, text).toBe(200);
  expect(body.ok, text).toBe(false);
  return body;
};

const TERMS = ['platform_terms', 'privacy'];
const caller = { name: 'Meena Rao', age: 30, consents: [...TERMS, 'profile_creation'] };
const seeker = {
  domain: 'seeker',
  caller,
  details: { name: 'Meena Rao', location: 'Hubli', age: 30, nameOfJobRolesInterestedIn: 'Welder' },
};
const posting = (extra: Record<string, unknown> = {}) => ({
  domain: 'provider',
  caller: { ...caller, name: 'Ravi Shet' },
  details: {
    jobProviderName: 'Shet Works',
    role: 'Welder',
    jobProviderLocation: 'Hubli',
    hiringManagerName: 'Asha',
    positions: 2,
    natureOfJob: 'Full-time',
    ...extra,
  },
});

const profilesOf = async (phone: string) => {
  const account = await store.findAccountByPhone(phone);
  return account ? db.select().from(items).where(eq(items.created_by, account.id)) : [];
};
const consentsOf = async (phone: string) => {
  const account = await store.findAccountByPhone(phone);
  if (!account) return [];
  const rows = await db
    .select({ category: consent_record.consentCategory, client: consent_record.actorClientId, channel: consent_record.channel })
    .from(consent_record)
    .where(and(eq(consent_record.userId, account.id), eq(consent_record.decision, 'given')));
  return rows.sort((a, b) => a.category.localeCompare(b.category));
};
const withdraw = async (phone: string, category: 'terms' | 'privacy' | 'profile_creation', itemId: string | null = null) => {
  const account = await store.findAccountByPhone(phone);
  if (!account) throw new Error('no account');
  await db.insert(consent_record).values({
    id: randomUUID(),
    userId: account.id,
    itemId,
    level: itemId === null ? 'user' : 'item',
    network: NETWORK,
    consentCategory: category,
    documentVersion: 1,
    decision: 'withdrawn',
    givenBy: 'self',
    source: 'self',
    acceptedAt: new Date(),
  });
};

describeIf('voice profile routes (integration)', () => {
  beforeAll(async () => {
    await schemaCache.warm();
    searchSignals.mockResolvedValue({ items: [], meta: { total: 0, limit: 50, offset: 0, sort_applied: 'relevance' } });
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    registerRouteAccess(app);
    await app.register(voice_routes, { prefix: '/api/v1/voice' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    const phones = Array.from({ length: next }, (_, i) => phoneAt(i + 1));
    const accounts = (await Promise.all(phones.map((phone) => store.findAccountByPhone(phone)))).flatMap((a) => (a ? [a.id] : []));
    if (accounts.length > 0) {
      const owned = await db.select({ id: items.item_id }).from(items).where(inArray(items.created_by, accounts));
      if (owned.length > 0) await db.delete(profile_contact).where(inArray(profile_contact.itemId, owned.map((o) => o.id)));
      await deleteConsentRecords(inArray(consent_record.userId, accounts));
      await db.delete(items).where(inArray(items.created_by, accounts));
      for (const id of accounts) await store.deleteAccount(id);
    }
    await db.delete(idempotency_key).where(like(idempotency_key.callerId, `voice:${BOT}`));
    schemaCache.cleanup();
  });

  describe('create', () => {
    it('opens the account, records the consent and puts the profile live, with the number on the call', async () => {
      const phone = newPhone();
      const data = await ok(phone, '', seeker);
      expect(data.profile).toMatchObject({
        relation: 'owner',
        domain: 'seeker',
        status: 'live',
        consent_given: true,
        missing_fields: [],
        details: { name: 'Meena Rao', nameOfJobRolesInterestedIn: 'Welder' },
      });
      expect(JSON.stringify(data)).not.toContain(phone.slice(1));
      const [row] = await profilesOf(phone);
      expect(row).toMatchObject({ item_id: data.profile.item_id, updated_by: ACTOR });
      expect(row.item_state).toHaveProperty('phone');
      expect(await store.findAccountByPhone(phone)).toMatchObject({ age: 30, onboardedVia: 'voice' });
      expect(await consentsOf(phone)).toEqual(
        ['privacy', 'profile_creation', 'terms'].map((category) => ({ category, client: BOT, channel: 'voice' })),
      );
    });

    it('asks for what is missing, and opens no account until it has it', async () => {
      const phone = newPhone();
      const ask = (sent: Record<string, unknown> | undefined) => refusal(phone, '', { ...seeker, caller: sent });
      expect(await ask(undefined)).toMatchObject({ code: 'INVALID_INPUT', next_step: expect.stringContaining('caller.name') });
      expect(await ask({ name: 'Meena' })).toMatchObject({ code: 'AGE_REQUIRED' });
      expect(await ask({ name: 'Meena', age: 30, consents: ['platform_terms', 'platform_terms'] })).toMatchObject({ code: 'CONSENT_REQUIRED' });
      expect(await ask({ ...caller, age: 16 })).toMatchObject({ code: 'U18_NOT_ALLOWED' });
      expect(await store.findAccountByPhone(phone)).toBeNull();
    });

    it('keeps what the caller agreed to when the profile itself is refused', async () => {
      const phone = newPhone();
      const wrong = await refusal(phone, '', { ...seeker, details: { ...seeker.details, workExperience: 'Lots' } });
      expect(wrong).toMatchObject({ code: 'INVALID_INPUT', next_step: expect.stringContaining('workExperience') });
      expect((await consentsOf(phone)).map((c) => c.category)).toEqual(['privacy', 'terms']);
      expect(await profilesOf(phone)).toEqual([]);
      // Next time the bot need not send them again, only the consent for the profile.
      expect(await refusal(phone, '', { ...seeker, caller: undefined })).toMatchObject({ code: 'CONSENT_REQUIRED', next_step: expect.stringContaining('profile_creation') });
      await ok(phone, '', { ...seeker, caller: { consents: ['profile_creation'] } });
    });

    it('makes one profile when it is sent twice in a call, and another in the next call', async () => {
      const phone = newPhone();
      const first = await ok(phone, '', seeker, { 'x-call-id': 'call-1' });
      const again = await ok(phone, '', { ...seeker, call_id: 'call-1' });
      expect(again.profile.item_id).toBe(first.profile.item_id);
      expect(await profilesOf(phone)).toHaveLength(1);
      await ok(phone, '', seeker, { 'x-call-id': 'call-2' });
      expect(await profilesOf(phone)).toHaveLength(2);
      const kept = await db.select().from(idempotency_key).where(eq(idempotency_key.callerId, `voice:${BOT}`));
      expect(JSON.stringify(kept)).not.toContain('Meena');
      expect(JSON.stringify(kept)).not.toContain(phone.slice(1));
    });

    it('without a call id, counts the same body within 10 minutes as a repeat', async () => {
      const phone = newPhone();
      const first = await ok(phone, '', seeker);
      const [a, b] = await Promise.all([ok(phone, '', seeker), ok(phone, '', seeker)]);
      expect([a.profile.item_id, b.profile.item_id]).toEqual([first.profile.item_id, first.profile.item_id]);
      const rows = await db.select().from(idempotency_key).where(eq(idempotency_key.callerId, `voice:${BOT}`));
      const latest = rows.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0];
      expect(latest.expiresAt.getTime() - latest.createdAt.getTime()).toBe(10 * 60_000);
    });

    it('makes one profile when both copies arrive at the same moment', async () => {
      const phone = newPhone();
      await ok(phone, '', seeker, { 'x-call-id': 'earlier' });
      const both = await Promise.all([1, 2].map(() => ok(phone, '', seeker, { 'x-call-id': 'same-moment' })));
      expect(both[0].profile.item_id).toBe(both[1].profile.item_id);
      expect(await profilesOf(phone)).toHaveLength(2);
    });

    it('says what a draft still needs', async () => {
      const phone = newPhone();
      const { location: _location, ...details } = seeker.details;
      const { profile } = await ok(phone, '', { ...seeker, details });
      expect(profile).toMatchObject({ status: 'draft', missing_fields: ['location'] });
      const done = await ok(phone, `/${profile.item_id}`, { details: { location: 'Hubli' } });
      expect(done.profile).toMatchObject({ status: 'live', missing_fields: [] });
    });

    it('finds matches for the new profile from its own words, before search has indexed it', async () => {
      const data = await ok(newPhone(), '', { ...seeker, include: 'matches' });
      expect(searchSignals.mock.lastCall?.[0]).toMatchObject({ domain: 'provider', q: 'Welder', anchorItemId: undefined });
      expect(data.matches).toMatchObject([{ item_id: data.profile.item_id, domain: 'provider', matched_to_profile: true }]);
    });

    it('asks which kind of profile, and lists the choices', async () => {
      const { domain: _domain, ...body } = seeker;
      expect(await refusal(newPhone(), '', body)).toMatchObject({ code: 'INVALID_INPUT', next_step: expect.stringContaining('domain provider') });
    });
  });

  describe('change', () => {
    it('changes the fields sent and leaves the rest, and who looks after it', async () => {
      const phone = newPhone();
      const { profile } = await ok(phone, '', seeker);
      const [before] = await profilesOf(phone);
      const changed = await ok(phone, `/${profile.item_id}`, { details: { nameOfJobRolesInterestedIn: 'Painter' } });
      expect(changed.profile.details).toMatchObject({ name: 'Meena Rao', nameOfJobRolesInterestedIn: 'Painter' });
      const [after] = await profilesOf(phone);
      expect(after).toMatchObject({ custodian_org_id: before.custodian_org_id, custodian_coordinator_id: before.custodian_coordinator_id });
    });

    it('never changes a phone number or an email address', async () => {
      const phone = newPhone();
      const { profile } = await ok(phone, '', posting());
      const [before] = await profilesOf(phone);
      for (const details of [
        { hiringManagerPhoneNumber: '+919800000001' },
        { hiringManagerEmail: 'new@example.org' },
        { role: 'Painter', hiringManagerPhoneNumber: null },
        { role: '+91 98000 00001' },
      ]) {
        expect(await refusal(phone, `/${profile.item_id}`, { details })).toMatchObject({ code: 'APP_ONLY' });
      }
      expect((await profilesOf(phone))[0]).toEqual(before);
    });

    it('takes back consent that was withdrawn, and lets the profile go on', async () => {
      const phone = newPhone();
      const { profile } = await ok(phone, '', seeker);
      const path = `/${profile.item_id}`;
      await withdraw(phone, 'terms');
      expect(await refusal(phone, path, { details: { age: 31 } })).toMatchObject({ code: 'CONSENT_REQUIRED' });
      await ok(phone, path, { caller: { consents: TERMS }, details: { age: 31 } });

      await ok(phone, `${path}/status`, { status: 'pause' });
      await withdraw(phone, 'profile_creation', profile.item_id);
      expect(await refusal(phone, `${path}/status`, { status: 'unpause' })).toMatchObject({
        code: 'CONSENT_REQUIRED',
        next_step: expect.stringContaining('profile_creation'),
      });
      expect((await ok(phone, path, { caller: { consents: ['profile_creation'] } })).profile.status).toBe('paused');
      expect((await ok(phone, `${path}/status`, { status: 'unpause' })).profile.status).toBe('live');
    });

    it('keeps the name on file, and refuses an age of 18 or under', async () => {
      const phone = newPhone();
      const { profile } = await ok(phone, '', seeker);
      await ok(phone, `/${profile.item_id}`, { caller: { name: 'Someone Else', age: 41 } });
      const account = await store.findAccountByPhone(phone);
      expect(account?.age).toBe(41);
      expect((await store.readContact(account?.id ?? ''))?.name).toBe('Meena Rao');
      expect(await refusal(phone, `/${profile.item_id}`, { caller: { age: 17 } })).toMatchObject({ code: 'U18_NOT_ALLOWED' });
      expect((await store.findAccountByPhone(phone))?.age).toBe(41);
    });

    it('needs something to change', async () => {
      const phone = newPhone();
      const { profile } = await ok(phone, '', seeker);
      expect(await refusal(phone, `/${profile.item_id}`, { details: {} })).toMatchObject({ code: 'INVALID_INPUT' });
    });
  });

  describe('someone the listing names', () => {
    it('can pause and unpause it but not change it, and what they agreed to is kept', async () => {
      const [owner, manager] = [newPhone(), newPhone()];
      const { profile } = await ok(owner, '', posting());
      const account = await store.findAccountByPhone(owner);
      const contactId = await db.transaction((tx) => store.findOrCreateContact(tx, { phone: manager }, ACTOR));
      await db.insert(profile_contact).values({
        itemId: profile.item_id,
        itemNetwork: NETWORK,
        itemDomain: 'provider',
        itemType: profile.item_type,
        contactId,
        role: 'hiring_manager',
        createdBy: ACTOR,
      });
      const path = `/${profile.item_id}`;
      const change = { caller: { name: 'Asha', age: 35, consents: TERMS }, details: { role: 'Painter' } };
      expect(await refusal(manager, path, change)).toMatchObject({ code: 'OWNER_ACTION_NEEDED' });
      expect(await consentsOf(manager)).toHaveLength(2);
      expect((await profilesOf(owner))[0].item_state).toMatchObject({ role: 'Welder' });

      const paused = await ok(manager, `${path}/status`, { status: 'pause' });
      expect(paused.profile).toMatchObject({ relation: 'contact', status: 'paused' });
      expect((await ok(manager, `${path}/status`, { status: 'unpause' })).profile.status).toBe('live');
      expect((await profilesOf(owner))[0].created_by).toBe(account?.id);
    });
  });

  describe('pause and unpause', () => {
    it('changes nothing when the status is already set', async () => {
      const phone = newPhone();
      const { profile } = await ok(phone, '', seeker);
      const path = `/${profile.item_id}/status`;
      await ok(phone, path, { status: 'pause' });
      const [before] = await profilesOf(phone);
      expect((await ok(phone, path, { status: 'pause' })).profile.status).toBe('paused');
      expect((await profilesOf(phone))[0].version).toBe(before.version);
    });

    it('says why a draft cannot be paused, and takes no other status', async () => {
      const phone = newPhone();
      const { location: _location, ...details } = seeker.details;
      const { profile } = await ok(phone, '', { ...seeker, details });
      const path = `/${profile.item_id}/status`;
      expect(await refusal(phone, path, { status: 'pause' })).toMatchObject({ code: 'INVALID_TRANSITION', message: expect.stringContaining('draft') });
      expect(await refusal(phone, path, { status: 'retire' })).toMatchObject({ code: 'INVALID_INPUT' });
    });

    it("answers someone else's profile as one that does not exist", async () => {
      const [owner, stranger] = [newPhone(), newPhone()];
      const { profile } = await ok(owner, '', seeker);
      const missing = await refusal(stranger, `/${randomUUID()}`, { details: { age: 40 } });
      expect(missing.code).toBe('ITEM_NOT_FOUND');
      expect(await refusal(stranger, `/${profile.item_id}`, { details: { age: 40 } })).toEqual(missing);
      expect(await refusal(stranger, `/${profile.item_id}/status`, { status: 'pause' })).toEqual(missing);
    });
  });
});

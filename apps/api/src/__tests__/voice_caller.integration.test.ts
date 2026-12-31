/**
 * `GET /api/v1/voice/caller` (#1065) and `POST /api/v1/voice/search` (#1272)
 * against real Postgres and Redis. Keycloak and signals-search are stand-ins.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import type { VoiceCallerData } from '@dpg/schemas';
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

const { isolateSchemaCache } = await import('../routes/v1/__tests__/isolated_schema_cache');
const schemaCache = isolateSchemaCache('c1065-voice-caller');
const { db } = await import('@api/db/postgres/drizzle_config');
const { profile_contact, consent_record } = await import('@api/db/postgres/schema');
const { items, item_actions, ensureItemPartition, ensureActionPartition } = await import('@dpg/database');
const { encryptPiiBlob, getPiiKey } = await import('@dpg/auth');
const store = await import('@/services/accounts/account_store');
const { registerRouteAccess } = await import('@/plugins/route_access');
const { deleteConsentRecords } = await import('@/services/consent/__tests__/consent_ledger_access');
const { resolveConsentVersion } = await import('@/services/consent_version');
const { default: voice_routes } = await import('../routes/v1/voice/voice_routes');

const NETWORK = 'blue_dot';
const ACTOR = 'service:integration-test';
const stamp = String(Date.now()).slice(-8);
const phones = { seeker: `+9198${stamp}`, employer: `+9197${stamp}`, manager: `+9196${stamp}`, stranger: `+9195${stamp}` };
const accounts: string[] = [];
const itemIds: string[] = [];
let app: FastifyInstance;

const person = async (phone: string, name: string) => {
  const id = randomUUID();
  const made = await store.createAccount({
    id,
    accountType: 'participant',
    subject: `sub-${id}`,
    name,
    email: `c1065-${id}@example.org`,
    emailVerified: false,
    phone,
    phoneVerified: true,
    actor: ACTOR,
    account: { age: 40 },
  });
  if (!made.ok) throw new Error(`account seed failed: ${made.code}`);
  accounts.push(id);
  return id;
};

const SCHEMAS = { seeker: 'profile_1.0', provider: 'job_posting_1.0' };
const profile = async (
  owner: string,
  domain: keyof typeof SCHEMAS,
  shown: Record<string, unknown>,
  hidden: Record<string, unknown> = {},
) => {
  const item_id = randomUUID();
  await db.insert(items).values({
    item_network: NETWORK,
    item_domain: domain,
    item_type: SCHEMAS[domain],
    item_id,
    item_instance_url: 'http://localhost',
    item_schema_url: 'http://localhost/schema',
    item_state: shown,
    item_private_state: encryptPiiBlob(JSON.stringify(hidden), getPiiKey()),
    item_locations: [],
    created_by: owner,
    lifecycle_status: 'live',
  });
  itemIds.push(item_id);
  return item_id;
};

const request = async (sourceId: string, sourceOwner: string, targetId: string, targetOwner: string, status: string, update_count: number) => {
  const [row] = await db
    .insert(item_actions)
    .values({
      partition_network: NETWORK,
      action_type: 'apply',
      action_status: status,
      update_count,
      source_item_network: NETWORK,
      source_item_domain: 'seeker',
      source_item_type: SCHEMAS.seeker,
      source_item_id: sourceId,
      source_item_instance_url: 'http://localhost',
      source_item_owner: sourceOwner,
      target_item_network: NETWORK,
      target_item_domain: 'provider',
      target_item_type: SCHEMAS.provider,
      target_item_id: targetId,
      target_item_instance_url: 'http://localhost',
      target_item_owner: targetOwner,
      requirements_snapshot: { note: 'Free from Monday', name: 'Meena Rao', phone: phones.seeker },
      created_by: ACTOR,
    })
    .returning({ action_id: item_actions.action_id });
  return row.action_id;
};

const consent = (userId: string, consentCategory: 'terms' | 'privacy', decision: 'given' | 'withdrawn', documentVersion: number) =>
  db.insert(consent_record).values({
    id: randomUUID(),
    userId,
    level: 'user',
    network: NETWORK,
    consentCategory,
    documentVersion,
    decision,
    givenBy: 'self',
    source: 'self',
    acceptedAt: new Date(),
  });

const call = async (phone: string, query = '') => {
  const res = await app.inject({ url: `/api/v1/voice/caller?${query}`, headers: { 'x-caller-phone': phone } });
  return { status: res.statusCode, text: res.body, body: res.json() };
};
const read = async (phone: string, query = ''): Promise<{ text: string; data: VoiceCallerData }> => {
  const { status, text, body } = await call(phone, query);
  expect(status, text).toBe(200);
  expect(body.ok, text).toBe(true);
  return { text, data: body.data };
};

describeIf('GET /api/v1/voice/caller (integration)', () => {
  let seeker = '';
  let employer = '';
  let resume = '';
  let posting = '';

  beforeAll(async () => {
    await ensureItemPartition(db, NETWORK, 'seeker');
    await ensureItemPartition(db, NETWORK, 'provider');
    await ensureActionPartition(db, NETWORK, 'apply');
    seeker = await person(phones.seeker, 'Meena Rao');
    employer = await person(phones.employer, 'Ravi Shet');
    resume = await profile(
      seeker,
      'seeker',
      { name: 'M***', phone: '+91***', age: 30, workExperience: 'Two years' },
      { name: 'Meena Rao', phone: phones.seeker },
    );
    posting = await profile(
      employer,
      'provider',
      { jobProviderName: 'Shet Works', role: 'Welder', hiringManagerName: 'A***' },
      { hiringManagerName: 'Asha', hiringManagerPhoneNumber: phones.manager, hiringManagerEmail: 'asha@example.org' },
    );
    const contactId = await db.transaction((tx) => store.findOrCreateContact(tx, { phone: phones.manager }, ACTOR));
    await db.insert(profile_contact).values({
      itemId: posting,
      itemNetwork: NETWORK,
      itemDomain: 'provider',
      itemType: SCHEMAS.provider,
      contactId,
      role: 'hiring_manager',
      createdBy: ACTOR,
    });
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    registerRouteAccess(app);
    await app.register(voice_routes, { prefix: '/api/v1/voice' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    if (itemIds.length > 0) {
      await db.delete(item_actions).where(inArray(item_actions.source_item_id, itemIds));
      await db.delete(profile_contact).where(inArray(profile_contact.itemId, itemIds));
      await db.delete(items).where(inArray(items.item_id, itemIds));
    }
    if (accounts.length > 0) await deleteConsentRecords(inArray(consent_record.userId, accounts));
    for (const id of accounts) await store.deleteAccount(id);
    schemaCache.cleanup();
  });

  it('answers a number nobody has with an empty caller', async () => {
    const { data } = await read(phones.stranger, 'include=requests');
    expect(data).toEqual({
      caller: { has_account: false, name: null, has_age: false, consents: [{ network: NETWORK, platform_terms: false, privacy: false }] },
      profiles: [],
      more_profiles: false,
      requests: [],
      more_requests: false,
    });
  });

  it('gives the owner their private details, without a phone or an email', async () => {
    const { data, text } = await read(phones.seeker);
    expect(data.caller).toMatchObject({ has_account: true, name: 'Meena Rao', has_age: true });
    expect(data.profiles).toHaveLength(1);
    expect(data.profiles[0]).toMatchObject({
      item_id: resume,
      relation: 'owner',
      details: { name: 'Meena Rao', age: 30, workExperience: 'Two years' },
      can: ['edit', 'pause', 'start_request', 'answer_request'],
      needs: [],
    });
    expect(data).not.toHaveProperty('requests');
    expect(text).not.toContain(stamp);
    expect(text).not.toContain('@');
  });

  it('gives a named contact the profile that names them, and what they still have to give', async () => {
    const { data, text } = await read(phones.manager);
    expect(data.caller.has_account).toBe(false);
    expect(data.profiles).toHaveLength(1);
    expect(data.profiles[0]).toMatchObject({
      item_id: posting,
      relation: 'contact',
      details: { role: 'Welder', hiringManagerName: 'Asha' },
      can: ['pause'],
      needs: ['AGE_REQUIRED', 'CONSENT_REQUIRED'],
    });
    expect(text).not.toContain(stamp);
    expect(text).not.toContain('asha@example.org');
  });

  it('lists requests with what each side can do, open ones first', async () => {
    const other = await profile(seeker, 'seeker', { name: 'M***', age: 30 }, { name: 'Meena Rao' });
    const waiting = await request(resume, seeker, posting, employer, 'created', 0);
    const rejected = await request(other, seeker, posting, employer, 'rejected', 1);

    const sent = (await read(phones.seeker, 'include=requests')).data.requests ?? [];
    expect(sent.map((r) => [r.action_id, r.direction, r.allowed_statuses])).toEqual([
      [waiting, 'sent', ['cancelled']],
      [rejected, 'sent', []],
    ]);
    expect(sent[0].other_party).toMatchObject({ item_id: posting, name: 'Shet Works', details: { role: 'Welder' } });

    const received = (await read(phones.employer, 'include=requests')).data.requests ?? [];
    expect(received.map((r) => [r.action_id, r.direction, r.allowed_statuses])).toEqual([
      [waiting, 'received', ['accepted', 'rejected']],
      [rejected, 'received', []],
    ]);
    // Hidden until the request is accepted.
    expect(received[0].other_party.name).toBeNull();
    expect(received[0].details).toEqual({ note: 'Free from Monday' });

    const capped = (await read(phones.seeker, 'include=requests&limit=1')).data;
    expect(capped.requests?.map((r) => r.action_id)).toEqual([waiting]);
    expect(capped).toMatchObject({ more_requests: true, more_profiles: true });
    expect(capped.profiles).toHaveLength(1);

    await db.update(item_actions).set({ action_status: 'accepted', update_count: 1 }).where(eq(item_actions.action_id, waiting));
    const accepted = await read(phones.employer, 'include=requests');
    expect(accepted.data.requests?.[0]).toMatchObject({ other_party: { name: 'Meena Rao' }, allowed_statuses: [] });
    expect(accepted.text).not.toContain(stamp);
  });

  it('reports withdrawn consent, and leaves the owner to fix it when a contact calls', async () => {
    const current = await resolveConsentVersion({ network: NETWORK, category: 'terms' });
    if (current === null) throw new Error('no terms are configured');
    await consent(employer, 'terms', 'given', current);
    expect((await read(phones.employer)).data.caller.consents[0]).toMatchObject({ platform_terms: true, privacy: false });
    await consent(employer, 'terms', 'withdrawn', current);
    const own = (await read(phones.employer)).data;
    expect(own.caller.consents[0].platform_terms).toBe(false);
    expect(own.profiles[0]).toMatchObject({ can: ['pause'], needs: ['CONSENT_REQUIRED'] });
    expect((await read(phones.manager)).data.profiles[0].needs).toContain('OWNER_ACTION_NEEDED');
  });

  it('keeps only the fields asked for', async () => {
    const { data } = await read(phones.employer, 'fields=role,hiringManagerPhoneNumber');
    expect(data.profiles[0].details).toEqual({ role: 'Welder' });
  });

  it('names a wrong field in a refusal the bot can read', async () => {
    const { status, body } = await call(phones.seeker, 'limit=50');
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(body.next_step).toContain('limit');
  });

  describe('search', () => {
    const search = async (phone: string, body: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/voice/search', headers: { 'x-caller-phone': phone }, payload: body });
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    };
    const row = (item_id: string, created_by: string | null, item_state: Record<string, unknown> = {}) => ({
      item_id,
      created_by,
      item_network: NETWORK,
      item_domain: 'provider',
      item_type: SCHEMAS.provider,
      item_state: { jobProviderName: 'Works', role: 'Fitter', salaryMin: 9000, hiringManagerName: 'A***', ...item_state },
      item_locations: [],
      item_instance_url: null,
      item_schema_url: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      lifecycle_status: 'live',
    });
    /** signals-search holding these rows, paged as it pages them. */
    const holds = (rows: ReturnType<typeof row>[]) =>
      searchSignals.mockImplementation(async ({ limit, offset, sort }) => ({
        items: rows.slice(offset, offset + limit),
        meta: { total: rows.length, limit, offset, sort_applied: sort },
      }));
    const ids = (body: { data: { listings: { item_id: string }[] } }) => body.data.listings.map((l) => l.item_id);

    it('ranks for a profile and leaves out open requests and the caller\'s own', async () => {
      const busy = await profile(employer, 'provider', { jobProviderName: 'Shet Works', role: 'Painter' });
      await request(resume, seeker, busy, employer, 'created', 0);
      const done = await profile(employer, 'provider', { jobProviderName: 'Shet Works', role: 'Driver' });
      await request(resume, seeker, done, employer, 'rejected', 1);
      const fresh = randomUUID();
      holds([row(busy, employer), row(randomUUID(), seeker), row(fresh, null, { role: '+91 98450 11111' }), row(done, employer)]);

      const body = await search(phones.seeker, { item_id: resume });
      expect(searchSignals.mock.lastCall?.[0]).toMatchObject({ anchorItemId: resume, domain: 'provider' });
      expect(ids(body)).toEqual([fresh, done]);
      expect(body.data.matched_to_profile).toBe(true);
      // The hidden manager name, the number typed as a role and the salary nobody asked for are not in it.
      expect(body.data.listings[0]).toMatchObject({ name: 'Works', details: {} });
      expect(body.data.listings[1].details).toEqual({ role: 'Fitter' });
      const chosen = await search(phones.seeker, { item_id: resume, fields: 'salaryMin,hiringManagerName' });
      expect(chosen.data.listings[1].details).toEqual({ salaryMin: 9000 });
    });

    it('returns 5 by default and 10 at most, reading on past what it leaves out', async () => {
      const others = Array.from({ length: 12 }, () => row(randomUUID(), null));
      holds([...Array.from({ length: 60 }, () => row(randomUUID(), seeker)), ...others]);
      expect(ids(await search(phones.seeker, { item_id: resume }))).toEqual(others.slice(0, 5).map((o) => o.item_id));
      expect(ids(await search(phones.seeker, { item_id: resume, limit: 10 }))).toHaveLength(10);
      expect(await search(phones.seeker, { item_id: resume, limit: 11 })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    });

    it('searches by words for a caller with no profile, and does not call the results matches', async () => {
      holds([row(randomUUID(), null)]);
      const body = await search(phones.stranger, { q: 'fitter in Hubli', domain: 'provider' });
      expect(searchSignals.mock.lastCall?.[0]).toMatchObject({ q: 'fitter in Hubli', anchorItemId: undefined });
      expect(body.data.matched_to_profile).toBe(false);
      expect(body.data.listings).toHaveLength(1);
    });

    it('asks which kind of listing when there is more than one', async () => {
      const body = await search(phones.stranger, { q: 'fitter' });
      expect(body).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
      expect(body.next_step).toContain('domain seeker');
      expect(body.next_step).toContain('domain provider');
      expect(await search(phones.stranger, {})).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    });

    it("answers someone else's profile as one that does not exist", async () => {
      const theirs = await search(phones.seeker, { item_id: posting });
      expect(theirs).toMatchObject({ ok: false, code: 'ITEM_NOT_FOUND' });
      expect(await search(phones.seeker, { item_id: randomUUID() })).toEqual(theirs);
    });

    it('adds the top matches to the caller lookup', async () => {
      const listing = randomUUID();
      holds([row(listing, null)]);
      const { data } = await read(phones.seeker, 'include=requests,matches');
      expect(data.requests).toBeDefined();
      expect(data.matches).toHaveLength(1);
      expect(data.matches?.[0]).toMatchObject({ domain: 'provider', matched_to_profile: true, listings: [{ item_id: listing }] });
      expect((await read(phones.stranger, 'include=matches')).data.matches).toEqual([]);
      expect((await read(phones.seeker)).data).not.toHaveProperty('matches');
    });
  });
});

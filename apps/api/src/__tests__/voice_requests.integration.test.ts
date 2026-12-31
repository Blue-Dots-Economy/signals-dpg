/**
 * The voice request routes (#1274) against real Postgres and Redis. Keycloak is
 * a stand-in. The app listens on the instance's own port, because a new request
 * goes through `/network/action/perform` over HTTP.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const blueDot = (process.env.SERVED_DOMAINS ?? '').includes('blue_dot/provider');
const describeIf = pg_url && blueDot ? describe : describe.skip;

const BOT = `voice-${randomUUID().slice(0, 8)}`;
process.env.VOICE_CLIENT_IDS = BOT;
process.env.NETWORK_CONFIG_LOCAL_FILE ??= '../../examples/schemas/blue_dot/network.json';
vi.mock('@/services/voice/voice_key', () => ({ signInVoiceBot: async () => ({ ok: true, client_id: BOT }) }));
vi.mock('@/services/auth/participant_identity', () => ({ createParticipantKeycloakIdentity: async () => ({ ok: true }) }));
vi.mock('@/notifications/notify_actions', () => ({ dispatchActionNotifications: async () => {} }));

const { isolateSchemaCache } = await import('../routes/v1/__tests__/isolated_schema_cache');
const schemaCache = isolateSchemaCache('c1274-voice-requests');
const { db } = await import('@api/db/postgres/drizzle_config');
const { profile_contact, consent_record, idempotency_key } = await import('@api/db/postgres/schema');
const { items, item_actions, ensureItemPartition } = await import('@dpg/database');
const { encryptPiiBlob, getPiiKey } = await import('@dpg/auth');
const { getCurrentApiBaseUrl } = await import('@/config');
const store = await import('@/services/accounts/account_store');
const { registerRouteAccess } = await import('@/plugins/route_access');
const { deleteConsentRecords } = await import('@/services/consent/__tests__/consent_ledger_access');
const { default: network_routes } = await import('../routes/v1/network/network_routes');
const { default: voice_routes } = await import('../routes/v1/voice/voice_routes');

const NETWORK = 'blue_dot';
const ACTOR = 'service:integration-test';
const SCHEMAS = { seeker: 'profile_1.0', provider: 'job_posting_1.0' };
const stamp = String(Date.now()).slice(-6);
let next = 0;
const phones: string[] = [];
const newPhone = () => {
  const phone = `+9196${stamp}${String((next += 1)).padStart(2, '0')}`;
  phones.push(phone);
  return phone;
};
const itemIds: string[] = [];
let app: FastifyInstance;

const accountOf = async (phone: string) => {
  const account = await store.findAccountByPhone(phone);
  if (!account) throw new Error('no account');
  return account.id;
};
const person = async (name: string) => {
  const id = randomUUID();
  const phone = newPhone();
  const made = await store.createAccount({
    id,
    accountType: 'participant',
    subject: `sub-${id}`,
    name,
    email: `c1274-${id}@example.org`,
    emailVerified: false,
    phone,
    phoneVerified: true,
    actor: ACTOR,
    account: { age: 40 },
  });
  if (!made.ok) throw new Error(`account seed failed: ${made.code}`);
  return { id, phone };
};
const profile = async (owner: string, domain: keyof typeof SCHEMAS, shown: Record<string, unknown>, hidden = {}) => {
  const item_id = randomUUID();
  await db.insert(items).values({
    item_network: NETWORK,
    item_domain: domain,
    item_type: SCHEMAS[domain],
    item_id,
    item_instance_url: getCurrentApiBaseUrl(),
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
const manage = async (itemId: string) => {
  const phone = newPhone();
  const contactId = await db.transaction((tx) => store.findOrCreateContact(tx, { phone }, ACTOR));
  await db.insert(profile_contact).values({
    itemId,
    itemNetwork: NETWORK,
    itemDomain: 'provider',
    itemType: SCHEMAS.provider,
    contactId,
    role: 'hiring_manager',
    createdBy: ACTOR,
  });
  return phone;
};
const withdrawTerms = (userId: string) =>
  db.insert(consent_record).values({
    id: randomUUID(),
    userId,
    level: 'user',
    network: NETWORK,
    consentCategory: 'terms',
    documentVersion: 1,
    decision: 'withdrawn',
    givenBy: 'self',
    source: 'self',
    acceptedAt: new Date(),
  });

const send = async (phone: string, path: string, payload: Record<string, unknown>, callId?: string) => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/voice/requests${path}`,
    headers: { 'x-caller-phone': phone, ...(callId && { 'x-call-id': callId }) },
    payload,
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.body).not.toContain(stamp);
  return res.json();
};
const ok = async (...args: Parameters<typeof send>) => {
  const body = await send(...args);
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.data.request;
};
const refusal = async (...args: Parameters<typeof send>) => {
  const body = await send(...args);
  expect(body.ok, JSON.stringify(body)).toBe(false);
  return body;
};
const actionRow = async (actionId: string) => (await db.select().from(item_actions).where(eq(item_actions.action_id, actionId)))[0];
const requestsFrom = (itemId: string) => db.select().from(item_actions).where(eq(item_actions.source_item_id, itemId));
const actionConsent = (actionId: string, stage: 'initiate' | 'accept') =>
  db.select().from(consent_record).where(and(eq(consent_record.actionId, actionId), eq(consent_record.actionStage, stage)));

const TERMS = ['platform_terms', 'privacy'];
const interview = { role: 'Welder', interview_time: '2027-01-12T10:30:00+05:30', interview_mode: 'in_person' };

describeIf('voice request routes (integration)', () => {
  let seeker = { id: '', phone: '' };
  let employer = { id: '', phone: '' };
  let resume = '';
  let posting = '';
  let manager = '';

  const apply = (extra: Record<string, unknown> = {}) => ({ item_id: resume, listing_id: posting, share_contact: true, ...extra });

  beforeAll(async () => {
    await schemaCache.warm();
    await ensureItemPartition(db, NETWORK, 'seeker');
    await ensureItemPartition(db, NETWORK, 'provider');
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    registerRouteAccess(app);
    await app.register(voice_routes, { prefix: '/api/v1/voice' });
    await app.register(network_routes, { prefix: '/api/v1/network' });
    await app.listen({ port: Number(new URL(getCurrentApiBaseUrl()).port), host: '127.0.0.1' });
  });

  // Fresh people each time: two profiles may have only one open request.
  beforeEach(async () => {
    seeker = await person('Meena Rao');
    employer = await person('Ravi Shet');
    resume = await profile(
      seeker.id,
      'seeker',
      { name: 'M***', phone: '+91***', age: 30, workExperience: 'Two years' },
      { name: 'Meena Rao', phone: seeker.phone },
    );
    posting = await profile(employer.id, 'provider', { jobProviderName: 'Shet Works', role: 'Welder' });
    manager = await manage(posting);
  });

  afterAll(async () => {
    await app?.close();
    if (itemIds.length > 0) {
      await db.delete(item_actions).where(inArray(item_actions.source_item_id, itemIds));
      await db.delete(profile_contact).where(inArray(profile_contact.itemId, itemIds));
    }
    const accounts = (await Promise.all(phones.map((phone) => store.findAccountByPhone(phone)))).flatMap((a) => (a ? [a.id] : []));
    if (accounts.length > 0) await deleteConsentRecords(inArray(consent_record.userId, accounts));
    if (itemIds.length > 0) await db.delete(items).where(inArray(items.item_id, itemIds));
    for (const id of accounts) await store.deleteAccount(id);
    await db.delete(idempotency_key).where(eq(idempotency_key.callerId, `voice:${BOT}`));
    schemaCache.cleanup();
  });

  it('gives the statement to read out until the caller agrees to share contact details', async () => {
    const asked = await refusal(seeker.phone, '', apply({ share_contact: undefined }));
    expect(asked).toMatchObject({ code: 'CONTACT_SHARING_REQUIRED', next_step: expect.stringContaining('share_contact') });
    expect(asked.message).toContain('I agree to share my contact details (name, email, phone) with this provider');
    expect(await refusal(seeker.phone, '', apply({ share_contact: false }))).toMatchObject({ code: 'CONTACT_SHARING_REQUIRED' });
    expect(await requestsFrom(resume)).toEqual([]);

    const made = await ok(seeker.phone, '', apply());
    expect(made).toMatchObject({
      action_type: 'apply',
      status: 'created',
      direction: 'sent',
      item_id: resume,
      other_party: { item_id: posting, name: 'Shet Works' },
      allowed_statuses: ['cancelled'],
    });
  });

  it('records the owner or the contact who acted, and the bot they used', async () => {
    const { action_id } = await ok(seeker.phone, '', apply());
    expect(await actionRow(action_id)).toMatchObject({ created_by: `account:${seeker.id}`, source_item_owner: seeker.id });
    expect(await actionConsent(action_id, 'initiate')).toMatchObject([
      { userId: seeker.id, actorAccountId: seeker.id, channel: 'voice', metadata: { voice_client_id: BOT } },
    ]);

    const path = `/${action_id}/status`;
    const answer = { status: 'accepted', share_contact: true };
    // The manager has no account yet: their own age and terms come first, and are kept.
    expect(await refusal(manager, path, answer)).toMatchObject({ code: 'INVALID_INPUT', next_step: expect.stringContaining('caller.name') });
    expect(await refusal(manager, path, { ...answer, caller: { name: 'Asha', consents: TERMS } })).toMatchObject({ code: 'AGE_REQUIRED' });
    const asked = await refusal(manager, path, { status: 'accepted', caller: { age: 35 } });
    expect(asked).toMatchObject({ code: 'CONTACT_SHARING_REQUIRED', message: expect.stringContaining('with this seeker') });

    expect(await ok(manager, path, answer)).toMatchObject({ status: 'accepted', direction: 'received', allowed_statuses: [] });
    const asha = await accountOf(manager);
    expect(await actionRow(action_id)).toMatchObject({ updated_by: `account:${asha}`, target_item_owner: employer.id });
    expect(await actionConsent(action_id, 'accept')).toMatchObject([
      { userId: employer.id, actorAccountId: asha, channel: 'voice', metadata: { voice_client_id: BOT } },
    ]);
  });

  it('lets a contact start a request, asks for its details and shows them to both sides', async () => {
    const invite = {
      item_id: posting,
      listing_id: resume,
      share_contact: true,
      caller: { name: 'Asha', age: 35, consents: TERMS },
      details: { role: 'Welder' },
    };
    expect(await refusal(manager, '', invite)).toMatchObject({ code: 'INVALID_INPUT', next_step: expect.stringContaining('interview_time') });
    const made = await ok(manager, '', { ...invite, caller: undefined, details: interview });
    expect(made).toMatchObject({ action_type: 'connect', details: interview, other_party: { name: null } });
    expect((await actionRow(made.action_id)).created_by).toBe(`account:${await accountOf(manager)}`);

    const seen = await app.inject({ url: '/api/v1/voice/caller?include=requests', headers: { 'x-caller-phone': seeker.phone } });
    expect(seen.json().data.requests).toMatchObject([
      { action_id: made.action_id, direction: 'received', details: interview, allowed_statuses: ['accepted', 'rejected'] },
    ]);
  });

  it('says when the owner must fix something, before asking the contact for anything', async () => {
    const { action_id } = await ok(seeker.phone, '', apply());
    await withdrawTerms(employer.id);
    const caller = { name: 'Asha', age: 35, consents: TERMS };
    expect(await refusal(manager, `/${action_id}/status`, { status: 'rejected', caller })).toMatchObject({ code: 'OWNER_ACTION_NEEDED' });
    expect(await refusal(employer.phone, `/${action_id}/status`, { status: 'rejected' })).toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect(await ok(employer.phone, `/${action_id}/status`, { status: 'rejected', caller: { consents: TERMS } })).toMatchObject({ status: 'rejected' });
  });

  it('makes one request when it is sent twice in a call', async () => {
    const first = await ok(seeker.phone, '', apply(), 'call-1');
    expect((await ok(seeker.phone, '', apply(), 'call-1')).action_id).toBe(first.action_id);
    expect(await requestsFrom(resume)).toHaveLength(1);
    expect(await refusal(seeker.phone, '', apply(), 'call-2')).toMatchObject({ code: 'ACTION_LIMIT_REACHED' });
  });

  it('makes one request when both copies arrive at the same moment', async () => {
    const both = await Promise.all([1, 2].map(() => ok(seeker.phone, '', apply())));
    expect(both[0].action_id).toBe(both[1].action_id);
    expect(await requestsFrom(resume)).toHaveLength(1);
  });

  it('lets only the sender withdraw and only the receiver answer', async () => {
    const { action_id } = await ok(seeker.phone, '', apply());
    const path = `/${action_id}/status`;
    expect(await refusal(seeker.phone, path, { status: 'accepted', share_contact: true })).toMatchObject({ code: 'INVALID_STATUS_TRANSITION' });
    expect(await refusal(employer.phone, path, { status: 'cancelled' })).toMatchObject({ code: 'INVALID_STATUS_TRANSITION' });

    // A paused profile can still take its request back.
    await db.update(items).set({ lifecycle_status: 'paused' }).where(eq(items.item_id, resume));
    expect(await refusal(employer.phone, path, { status: 'accepted', share_contact: true })).toMatchObject({ code: 'PROFILE_NOT_LIVE' });
    expect(await ok(seeker.phone, path, { status: 'cancelled' })).toMatchObject({ status: 'cancelled', allowed_statuses: [] });
    const before = await actionRow(action_id);
    expect(await ok(seeker.phone, path, { status: 'cancelled' })).toMatchObject({ status: 'cancelled' });
    expect((await actionRow(action_id)).version).toBe(before.version);
    // Without the statement: there is nothing left to agree to.
    expect(await refusal(employer.phone, path, { status: 'accepted' })).toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
      message: expect.stringContaining('cancelled'),
    });
  });

  it('does not take back a request that was answered', async () => {
    const { action_id } = await ok(seeker.phone, '', apply());
    await ok(employer.phone, `/${action_id}/status`, { status: 'rejected' });
    expect(await refusal(seeker.phone, `/${action_id}/status`, { status: 'cancelled' })).toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
      message: expect.stringContaining('rejected'),
    });
  });

  it("answers someone else's request or profile as one that does not exist", async () => {
    const { action_id } = await ok(seeker.phone, '', apply());
    const stranger = await person('Someone Else');
    const missing = await refusal(stranger.phone, `/${randomUUID()}/status`, { status: 'rejected' });
    expect(missing.code).toBe('ACTION_NOT_FOUND');
    expect(await refusal(stranger.phone, `/${action_id}/status`, { status: 'rejected' })).toEqual(missing);
    expect(await refusal(stranger.phone, '/not-an-id/status', { status: 'rejected' })).toEqual(missing);
    expect(await refusal(stranger.phone, '', apply())).toMatchObject({ code: 'ITEM_NOT_FOUND' });
  });

  it('says why a request cannot be sent', async () => {
    expect(await refusal(seeker.phone, '', apply({ listing_id: randomUUID() }))).toMatchObject({
      code: 'ITEM_NOT_FOUND',
      next_step: expect.stringContaining('Search again'),
    });
    expect(await refusal(seeker.phone, '', apply({ action_type: 'connect' }))).toMatchObject({
      code: 'INVALID_INPUT',
      next_step: expect.stringContaining('apply'),
    });
    const other = await profile(seeker.id, 'seeker', { age: 30 });
    expect(await refusal(seeker.phone, '', apply({ listing_id: other }))).toMatchObject({ code: 'INVALID_INPUT' });
    const second = await profile(employer.id, 'provider', { jobProviderName: 'Shet Works', role: 'Painter' });
    expect(await refusal(employer.phone, '', apply({ item_id: posting, listing_id: second }))).toMatchObject({ code: 'SELF_ACTION_NOT_ALLOWED' });
    await db.update(items).set({ lifecycle_status: 'paused' }).where(eq(items.item_id, resume));
    expect(await refusal(seeker.phone, '', apply())).toMatchObject({ code: 'PROFILE_NOT_LIVE', next_step: 'Offer to unpause it.' });
  });
});

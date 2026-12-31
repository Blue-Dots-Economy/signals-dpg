/**
 * The voice fence (#1050) on the real voice routes, against real Postgres and
 * Redis. A voice bot is an `x-api-key` whose service org slug is in
 * `VOICE_CLIENT_IDS`; the fence runs in `enforce` mode unless a test switches
 * it to `log`.
 *
 * Run:
 *   docker compose up -d db redis
 *   SERVED_DOMAINS=blue_dot/seeker pnpm --filter api test:integration src/__tests__/voice_fence.integration.test.ts
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inArray } from 'drizzle-orm';

vi.mock('@/utils/notificationClient', () => ({ getNotificationClient: () => undefined }));
vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const VOICE_SLUG = `c1050-voice-${run}`;
const OTHER_SLUG = `c1050-other-${run}`;

// src/config.ts reads these at import, so they are set before the dynamic imports.
// CI sets a bare host; the schema-cache warmup needs a URL.
if (!/^https?:\/\//.test(process.env.API_DOMAIN ?? '')) process.env.API_DOMAIN = 'http://localhost';
// CI serves blue_dot but leaves the network file at its yellow_dot default:
// read the served network's example file unless one is set.
const servedNetwork = (process.env.SERVED_DOMAINS ?? '').split(',')[0]?.split('/')[0];
if (process.env.NETWORK_CONFIG_LOCAL_FILE === undefined && servedNetwork) {
  process.env.NETWORK_CONFIG_LOCAL_FILE = `../../examples/schemas/${servedNetwork}/network.json`;
}
process.env.VOICE_FENCE_MODE = 'enforce';
process.env.VOICE_CLIENT_IDS = VOICE_SLUG;
const { isolateSchemaCache } = await import('../routes/v1/__tests__/isolated_schema_cache');
const schemaCache = isolateSchemaCache('c1050-voice-fence');

const { db } = await import('@api/db/postgres/drizzle_config');
const { redis } = await import('@api/db/secondary/redis');
const { organization, member, apikey } = await import('@api/db/postgres/schema/auth');
const { profile_contact } = await import('@api/db/postgres/schema');
const { items, ensureItemPartition, ensureActionPartition, ensureActionEventPartition } = await import('@dpg/database');
const store = await import('@/services/accounts/account_store');
const { authConfig } = await import('@/config');
const { resolveBindings } = await import('../routes/v1/__tests__/integration_helpers');
const { isVoiceProfile, voiceContactId } = await import('@/services/authz/voice_scope');
const { resolveVoiceCallerNumber } = await import('@/services/authz/voice_caller_number');
const { registerRouteAccess } = await import('@/plugins/route_access');
const { admin_routes } = await import('../routes/v1/admin/admin_routes');
const { default: action_routes } = await import('../routes/v1/action/action_routes');
const { default: legacy_item_routes } = await import('../routes/v1/item/legacy_item_routes');

const hashKey = (raw: string) => createHash('sha256').update(raw).digest('base64url');
const PHONE_A = `+9198${String(Date.now()).slice(-8)}`;
const PHONE_B = `+9197${String(Date.now()).slice(-8)}`;

const accountA = randomUUID();
const accountB = randomUUID();
const accountC = randomUUID();
const orgs = [
  // One service account per org: a key owner in two service orgs has no principal.
  { id: `org_${randomUUID()}`, svc: randomUUID(), slug: VOICE_SLUG, key: `sk_signals_${randomBytes(24).toString('hex')}` },
  { id: `org_${randomUUID()}`, svc: randomUUID(), slug: OTHER_SLUG, key: `sk_signals_${randomBytes(24).toString('hex')}` },
];
const [voice, other] = orgs as [(typeof orgs)[number], (typeof orgs)[number]];

let app: FastifyInstance;
let binding: Awaited<ReturnType<typeof resolveBindings>>['primary'];
let profileA = '';
let profileB = '';
let linkedToA = '';
let contactA = '';

const headers = (org = voice) => ({ 'x-api-key': org.key, 'x-acting-org-id': org.id });

const liveItem = async (owner: string) => {
  const id = randomUUID();
  await db.insert(items).values({
    item_network: binding.network,
    item_domain: binding.domain,
    item_type: binding.item_type,
    item_id: id,
    item_instance_url: 'http://localhost:2742',
    item_schema_url: `http://localhost:2742/api/v1/network/schema/${binding.network}/${binding.domain}/${binding.item_type}`,
    item_state: {},
    item_locations: [],
    created_by: owner,
    lifecycle_status: 'live',
  });
  return id;
};

const participant = async (id: string, phone: string) => {
  const result = await store.createAccount({
    id,
    accountType: 'participant',
    subject: `sub-${id}`,
    name: `c1050-${id}`,
    email: `c1050-${id}@signals.local`,
    emailVerified: true,
    phone,
    phoneVerified: true,
    actor: 'service:integration-test',
    // With no age on file, a seeker's requests cannot be listed by a bot.
    account: { age: 30 },
  });
  if (!result.ok) throw new Error(`account seed failed: ${result.code}`);
};

describeIf('voice fence (integration)', () => {
  beforeAll(async () => {
    await schemaCache.warm();
    binding = (await resolveBindings()).primary;
    await ensureItemPartition(db, binding.network, binding.domain);
    await ensureActionPartition(db, binding.network, 'apply');
    await ensureActionEventPartition(db, binding.network, 'apply');

    for (const o of orgs) {
      await store.createAccount({
        id: o.svc,
        accountType: 'service',
        subject: `svc-${o.svc}`,
        name: o.slug,
        email: null,
        emailVerified: false,
        phone: null,
        phoneVerified: false,
        actor: 'service:integration-test',
      });
    }
    const now = new Date();
    await db.insert(organization).values(orgs.map((o) => ({ id: o.id, slug: o.slug, name: o.slug, type: 'network_service', createdAt: now })));
    await db.insert(member).values(
      orgs.map((o) => ({ id: `mem_${randomUUID()}`, organizationId: o.id, userId: o.svc, role: 'service', createdAt: now })),
    );
    await db.insert(apikey).values(
      orgs.map((o) => ({
        id: `key_${randomUUID()}`,
        name: o.slug,
        key: hashKey(o.key),
        userId: o.svc,
        referenceId: o.svc,
        configId: 'default',
        start: o.key.slice(0, 6),
        prefix: 'sk_signals_',
        enabled: true,
        rateLimitEnabled: false,
        createdAt: now,
        updatedAt: now,
      })),
    );

    await participant(accountA, PHONE_A);
    await participant(accountB, PHONE_B);
    await participant(accountC, `+9196${String(Date.now()).slice(-8)}`);
    profileA = await liveItem(accountA);
    profileB = await liveItem(accountB);
    // Owned by C but naming A's contact (#1047): in A's caller set.
    linkedToA = await liveItem(accountC);
    contactA = (await store.readContactKeys(accountA))?.contactId ?? '';
    await db.insert(profile_contact).values({
      itemId: linkedToA,
      itemNetwork: binding.network,
      itemDomain: binding.domain,
      itemType: binding.item_type,
      contactId: contactA,
      role: 'phone',
      createdBy: 'service:integration-test',
    });

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    registerRouteAccess(app);
    await app.register(admin_routes, { prefix: '/api/v1/admin' });
    await app.register(action_routes, { prefix: '/api/v1/action' });
    await app.register(legacy_item_routes, { prefix: '/api/v1/item' });
    await app.ready();
  });

  afterAll(async () => {
    try {
      if (linkedToA !== '') await db.delete(profile_contact).where(inArray(profile_contact.itemId, [linkedToA]));
      await db.delete(items).where(inArray(items.created_by, [accountA, accountB, accountC]));
      await db.delete(apikey).where(inArray(apikey.userId, orgs.map((o) => o.svc)));
      await db.delete(member).where(inArray(member.userId, orgs.map((o) => o.svc)));
      await db.delete(organization).where(inArray(organization.id, orgs.map((o) => o.id)));
      for (const id of [accountA, accountB, accountC, ...orgs.map((o) => o.svc)]) await store.deleteAccount(id);
      const keys = await redis.keys(`voice:*:${VOICE_SLUG}*`);
      if (keys.length > 0) await redis.del(...keys);
    } finally {
      if (app) await app.close();
      schemaCache.cleanup();
    }
  });

  describe('caller set', () => {
    it("holds the profiles of the number's accounts and those naming its contact", async () => {
      const contactId = await voiceContactId(PHONE_A);
      expect(contactId).toBe(contactA);
      expect(await isVoiceProfile(profileA, contactId)).toBe(true);
      expect(await isVoiceProfile(linkedToA, contactId)).toBe(true);
      expect(await isVoiceProfile(profileB, contactId)).toBe(false);
      expect(await isVoiceProfile(profileA, contactId, { item_network: 'nope' })).toBe(false);
    });

    it('is empty for a number no one holds', async () => {
      expect(await voiceContactId('+919000000001')).toBeNull();
      expect(await isVoiceProfile(profileA, null)).toBe(false);
    });

    it('reads the number of the acting_as_user_id account', async () => {
      const request = { method: 'POST', routeOptions: { url: '/api/v1/action/perform' }, body: { acting_as_user_id: accountA }, query: {} };
      expect(await resolveVoiceCallerNumber(request)).toEqual({
        ok: true,
        phone: PHONE_A,
      });
    });
  });

  describe('GET /admin/participant', () => {
    it("answers the caller's own lookup", async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(PHONE_A)}`,
        headers: headers(),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().user_id).toBe(accountA);
      expect(res.json().items.map((i: { item_id: string }) => i.item_id)).toContain(profileA);
    });

    it("refuses a lookup whose email lands on another person's account", async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(PHONE_A)}&email=${encodeURIComponent(`c1050-${accountB}@signals.local`)}`,
        headers: headers(),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('voice_contact_change_blocked');
    });

    it('refuses a lookup with no caller number', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/participant?email=${encodeURIComponent(`c1050-${accountA}@signals.local`)}`,
        headers: headers(),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('voice_caller_number_missing');
    });
  });

  describe('POST /admin/participant', () => {
    it('refuses an update of a profile outside the caller set', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: headers(),
        payload: { phone_number: PHONE_A, name: 'A', channel: 'voice', item_id: profileB, network: binding.network, domain: binding.domain, item_type: binding.item_type, item_state: {} },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('voice_profile_not_callers');
    });

    it('lets an update of a profile in the caller set past the fence', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: headers(),
        payload: { phone_number: PHONE_A, name: 'A', channel: 'voice', item_id: profileA, network: binding.network, domain: binding.domain, item_type: binding.item_type, item_state: {} },
      });
      expect(String(res.json().code ?? '')).not.toMatch(/^voice_/);
    });
  });

  describe('POST /action/perform', () => {
    const body = (sourceId: string) => ({
      action_type: 'apply',
      acting_as_user_id: accountA,
      source_item: { item_network: binding.network, item_domain: binding.domain, item_type: binding.item_type, item_id: sourceId },
      target_item: {
        item_network: binding.network,
        item_domain: binding.domain,
        item_type: binding.item_type,
        item_id: profileB,
        item_instance_url: 'http://localhost:2742',
      },
    });

    it('refuses an action from a profile outside the caller set', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/action/perform', headers: headers(), payload: body(profileB) });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('voice_profile_not_callers');
    });

    it('lets an action from a profile in the caller set past the fence', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/action/perform', headers: headers(), payload: body(profileA) });
      expect(String(res.json().code ?? '')).not.toMatch(/^voice_/);
    });
  });

  describe('caller named outside the field the handler reads', () => {
    const ambiguous = 'voice_caller_number_ambiguous';

    // Fastify does not parse a GET body, so neither the fence nor the handler
    // sees one: the lookup is the query's caller. (A parsed body is refused;
    // see the unit test.)
    it('GET /admin/participant: a body phone_number never reaches the lookup', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(PHONE_A)}`,
        headers: { ...headers(), 'content-type': 'application/json' },
        payload: JSON.stringify({ phone_number: PHONE_B }),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().user_id).toBe(accountA);
    });

    it('GET /admin/participant: refuses acting_as_user_id in the query', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(PHONE_A)}&acting_as_user_id=${accountB}`,
        headers: headers(),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe(ambiguous);
    });

    it('POST /admin/participant: refuses a query phone_number that differs from the body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(PHONE_B)}`,
        headers: headers(),
        payload: { phone_number: PHONE_A, name: 'A', channel: 'voice', item_id: profileA, network: binding.network, domain: binding.domain, item_type: binding.item_type, item_state: {} },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe(ambiguous);
    });

    it('POST /admin/participant: refuses acting_as_user_id', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/participant?acting_as_user_id=${accountA}`,
        headers: headers(),
        payload: { phone_number: PHONE_A, name: 'A', channel: 'voice' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe(ambiguous);
    });

    it('POST /action/perform: refuses a query acting_as_user_id that differs from the body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/action/perform?acting_as_user_id=${accountB}`,
        headers: headers(),
        payload: {
          action_type: 'apply',
          acting_as_user_id: accountA,
          source_item: { item_network: binding.network, item_domain: binding.domain, item_type: binding.item_type, item_id: profileA },
          target_item: { item_network: binding.network, item_domain: binding.domain, item_type: binding.item_type, item_id: profileB, item_instance_url: 'http://localhost:2742' },
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe(ambiguous);
    });

    it('POST /action/perform: refuses a query phone_number beside the body account', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/action/perform?phone_number=${encodeURIComponent(PHONE_B)}`,
        headers: headers(),
        payload: {
          action_type: 'apply',
          acting_as_user_id: accountA,
          source_item: { item_network: binding.network, item_domain: binding.domain, item_type: binding.item_type, item_id: profileA },
          target_item: { item_network: binding.network, item_domain: binding.domain, item_type: binding.item_type, item_id: profileB, item_instance_url: 'http://localhost:2742' },
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe(ambiguous);
    });
  });

  describe('routes outside the allowlist', () => {
    it('refuses a voice caller with VOICE_ROUTE_NOT_ALLOWED', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/action/export',
        headers: headers(),
        payload: {},
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('voice_route_not_allowed');
    });

    it('leaves another service caller alone', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/action/export',
        headers: headers(other),
        payload: {},
      });
      expect(String(res.json().code ?? '')).not.toMatch(/^voice_/);
    });
  });

  describe('log mode', () => {
    it('logs and lets the request through', async () => {
      authConfig.voice_fence_mode = 'log';
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/action/export',
          headers: headers(),
          payload: {},
        });
        expect(String(res.json().code ?? '')).not.toMatch(/^voice_/);
      } finally {
        authConfig.voice_fence_mode = 'enforce';
      }
    });
  });

  // They carry no caller number: `log` lets them through, `enforce` refuses.
  describe('calls kept until the rollover ends', () => {
    const calls = (): InjectOptions[] => [
      { method: 'GET', url: `/api/v1/action/fetch?acting_as_user_id=${accountA}` },
      { method: 'POST', url: '/api/v1/action/update-status', payload: { action_id: randomUUID(), action_status: 'cancelled', acting_as_user_id: accountA } },
      // An id no item has, so the profile the other tests use is not changed.
      { method: 'POST', url: '/api/v1/item/lifecycle', payload: { item_id: randomUUID(), action: 'pause' } },
    ];
    const send = async () => Promise.all(calls().map((call) => app.inject({ ...call, headers: headers() })));

    it('reach their handlers in log mode, up to the per-minute limit', async () => {
      const limit = authConfig.voice_rate_limit_per_minute;
      authConfig.voice_fence_mode = 'log';
      await redis.del(`voice:rl:${VOICE_SLUG}`);
      authConfig.voice_rate_limit_per_minute = 3;
      try {
        const [list, update, lifecycle] = await send();
        expect(list?.statusCode).toBe(200);
        expect(list?.json().meta.total).toBe(0);
        expect(update?.json().results[0].error).toBe('ACTION_NOT_FOUND');
        expect(lifecycle?.json().error).toBe('ITEM_NOT_FOUND');
        for (const res of await send()) {
          expect(res.statusCode).toBe(429);
          expect(res.json().error).toBe('RATE_LIMITED');
        }
      } finally {
        authConfig.voice_fence_mode = 'enforce';
        authConfig.voice_rate_limit_per_minute = limit;
        await redis.del(`voice:rl:${VOICE_SLUG}`);
      }
    });

    it('are refused in enforce mode', async () => {
      for (const res of await send()) {
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe('voice_caller_number_missing');
      }
    });
  });

  describe('rate limit', () => {
    it.each(['enforce', 'log'] as const)('refuses past VOICE_RATE_LIMIT_PER_MINUTE for the key in %s mode', async (mode) => {
      authConfig.voice_fence_mode = mode;
      const limit = authConfig.voice_rate_limit_per_minute;
      await redis.del(`voice:rl:${VOICE_SLUG}`);
      authConfig.voice_rate_limit_per_minute = 1;
      try {
        const url = `/api/v1/admin/participant?phone_number=${encodeURIComponent(PHONE_A)}`;
        expect((await app.inject({ method: 'GET', url, headers: headers() })).statusCode).toBe(200);
        const second = await app.inject({ method: 'GET', url, headers: headers() });
        expect(second.statusCode).toBe(429);
        expect(second.json().code).toBe('rate_limited');
      } finally {
        authConfig.voice_fence_mode = 'enforce';
        authConfig.voice_rate_limit_per_minute = limit;
        await redis.del(`voice:rl:${VOICE_SLUG}`);
      }
    });
  });
});

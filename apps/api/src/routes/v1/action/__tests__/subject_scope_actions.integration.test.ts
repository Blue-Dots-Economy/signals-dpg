/**
 * The standard action routes in a child's own session (minor session T5/T6)
 * against real Postgres and Redis, a loopback JWKS, a fake OPA and real `sid`
 * browser sessions bound to identity rows. Two siblings share the guardian's
 * phone. A child reads and acts only on the actions of its own profiles, never
 * a sibling's or the guardian's other profiles, and every write needs the
 * guardian's code.
 *
 * Run:
 *   docker compose up -d db redis
 *   SERVED_DOMAINS=blue_dot/seeker,blue_dot/provider API_DOMAIN=http://localhost:2742 \
 *     pnpm --filter api test:integration src/routes/v1/action/__tests__/subject_scope_actions.integration.test.ts
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

vi.mock('@/utils/notificationClient', () => ({ getNotificationClient: () => undefined }));
vi.mock('@/notifications/notify_actions', () => ({ dispatchActionNotifications: async () => {} }));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const served = (process.env.SERVED_DOMAINS ?? '').split(',');
const describeIf =
  pg_url && served.includes('blue_dot/seeker') && served.includes('blue_dot/provider') ? describe : describe.skip;

const NETWORK = 'blue_dot';
const SEEKER = { domain: 'seeker', type: 'profile_1.0' };
const PROVIDER = { domain: 'provider', type: 'job_posting_1.0' };
const ACTION_TYPE = 'apply';
const run = randomUUID().slice(0, 8);
const KID = 'subject-scope-actions-key';
const YEAR = new Date().getUTCFullYear();
const TEST_OTP = '000000';

const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk: JWK = { ...(await exportJWK(publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
const jwksServer: Server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
const address = jwksServer.address();
if (address === null || typeof address === 'string') throw new Error('JWKS server has no port');
const opaServer: Server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ result: { allow: true, reasons: [], mode: 'enforce' } }));
});
await new Promise<void>((resolve) => opaServer.listen(0, '127.0.0.1', resolve));
const opaAddress = opaServer.address();
if (opaAddress === null || typeof opaAddress === 'string') throw new Error('OPA server has no port');

// src/config.ts reads these at import, so they are set before the dynamic imports.
process.env.KEYCLOAK_BASE_URL = `http://127.0.0.1:${address.port}`;
process.env.KEYCLOAK_INTERNAL_BASE_URL = `http://127.0.0.1:${address.port}`;
process.env.OPA_URL = `http://127.0.0.1:${opaAddress.port}`;
process.env.CREATE_TEST_OTP = 'true';
process.env.MINOR_SESSIONS_ENABLED = 'true';
const { isolateSchemaCache } = await import('../../__tests__/isolated_schema_cache');
const schemaCache = isolateSchemaCache('subject-scope-actions');

const { db } = await import('@api/db/postgres/drizzle_config');
const { redis } = await import('@api/db/secondary/redis');
const guardianOtp = await import('@/services/guardian_otp');
const { consent_record, profile_contact, user_identities } = await import('@api/db/postgres/schema');
const database = await import('@dpg/database');
const { items, item_actions } = database;
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount, insertChildIdentity, readContactKeys, findIdentitiesBySubject } = await import(
  '@/services/accounts/account_store'
);
const { createSession } = await import('@/services/auth/browser_session');
const { keycloakConfig, getCurrentApiBaseUrl } = await import('@/config');
const { default: actions_routes } = await import('../actions_routes');
const { default: network_routes } = await import('../../network/network_routes');
const { registerRouteAccess } = await import('@/plugins/route_access');

type Headers = Record<string, string>;

let app: FastifyInstance;
let instanceUrl = '';
const accountIds: string[] = [];
let guardianId = '';
let employerId = '';
let guardianHeaders: Headers = {};
let headersA: Headers = {};
let headersB: Headers = {};
let profileA = '';
let profileB = '';
let guardianProfile = '';
let jobA = '';
let jobB = '';
let jobG = '';
let actionA = '';
let actionB = '';
let actionG = '';

const mint = (sub: string) =>
  new SignJWT({
    azp: 'signals-ui',
    realm_access: { roles: ['signals_participant'] },
    email: `seed-${guardianId}@signals.local`,
    email_verified: true,
  })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(keycloakConfig.issuer)
    .setSubject(sub)
    .setAudience(['signals-ui'])
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

const session = async (sub: string, identityId: string): Promise<Headers> => {
  const sid = randomBytes(16).toString('hex');
  const csrf = randomBytes(16).toString('hex');
  const now = Date.now();
  await createSession(sid, {
    accessToken: await mint(sub),
    refreshToken: 'unused',
    accessTokenExp: now + 5 * 60_000,
    refreshTokenExp: now + 60 * 60_000,
    csrfToken: csrf,
    appOrigin: 'http://localhost:5173',
    createdAt: now,
    identityId,
  });
  return { cookie: `sid=${sid}`, 'x-csrf-token': csrf };
};

const liveItem = async (kind: typeof SEEKER, owner: string, birthYear: number | null = null) => {
  const id = randomUUID();
  await db.insert(items).values({
    item_network: NETWORK,
    item_domain: kind.domain,
    item_type: kind.type,
    item_id: id,
    item_instance_url: instanceUrl,
    item_schema_url: `${instanceUrl}/api/v1/network/schema/${NETWORK}/${kind.domain}/${kind.type}`,
    item_state: {},
    item_locations: [],
    created_by: owner,
    subject_birth_year: birthYear,
    lifecycle_status: 'live',
  });
  return id;
};

const linkToChild = async (itemId: string, contactId: string, identityId: string) => {
  await db.insert(profile_contact).values({
    itemId,
    itemNetwork: NETWORK,
    itemDomain: SEEKER.domain,
    itemType: SEEKER.type,
    contactId,
    role: 'subject',
    subjectIdentityId: identityId,
    createdBy: 'service:integration-test',
  });
};

const createBody = (sourceId: string, targetId: string) => ({
  action_type: ACTION_TYPE,
  source_item: { item_network: NETWORK, item_domain: SEEKER.domain, item_type: SEEKER.type, item_id: sourceId },
  target_item: {
    item_network: NETWORK,
    item_domain: PROVIDER.domain,
    item_type: PROVIDER.type,
    item_id: targetId,
    item_instance_url: instanceUrl,
  },
  consent: { acknowledged: true, version: 1 },
});

type Payload = Record<string, unknown> | unknown[];
const inject = (method: 'GET' | 'POST', url: string, headers: Headers, payload?: Payload) =>
  app.inject({
    method,
    url,
    headers: payload === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

/** The request, then its repeat with the guardian's code after the 428. */
const approved = async (method: 'GET' | 'POST', url: string, headers: Headers, payload?: Payload) => {
  // Every challenge goes to the one guardian contact; its hourly send limit is not under test here.
  const sent = await redis.keys('guardian_otp:crl:*');
  if (sent.length > 0) await redis.del(...sent);
  const first = await inject(method, url, headers, payload);
  expect(first.statusCode, first.body).toBe(428);
  return inject(method, url, { ...headers, 'x-guardian-otp': TEST_OTP }, payload);
};

/** A target the child does not hold: the route's 404 at once, and no code is sent. */
const refusedUnasked = async (method: 'GET' | 'POST', url: string, headers: Headers, payload?: Payload) => {
  const before = (await redis.keys('guardian_otp:code:*')).length;
  const res = await inject(method, url, headers, payload);
  expect(res.statusCode, res.body).toBe(404);
  expect(await redis.keys('guardian_otp:code:*')).toHaveLength(before);
  return res;
};

const actionIdsOf = (body: string): string[] =>
  (JSON.parse(body) as { data: Array<{ action_id: string }> }).data.map((d) => d.action_id).sort();

const statusOf = async (actionId: string) => {
  const [row] = await db
    .select({ status: item_actions.action_status })
    .from(item_actions)
    .where(and(eq(item_actions.partition_network, NETWORK), eq(item_actions.action_id, actionId)));
  return row?.status;
};

describeIf('standard action routes in a child session (integration, minor session T5/T6)', () => {
  beforeAll(async () => {
    await schemaCache.warm();
    instanceUrl = getCurrentApiBaseUrl();
    await database.ensureItemPartition(db, NETWORK, SEEKER.domain);
    await database.ensureItemPartition(db, NETWORK, PROVIDER.domain);
    await database.ensureActionPartition(db, NETWORK, ACTION_TYPE);
    await database.ensureActionEventPartition(db, NETWORK, ACTION_TYPE);

    guardianId = randomUUID();
    await seedAccount(guardianId, { accountType: 'participant', account: { age: 40 } });
    employerId = randomUUID();
    await seedAccount(employerId, { accountType: 'participant', account: { age: 40 } });
    accountIds.push(guardianId, employerId);
    const keys = await readContactKeys(guardianId);
    if (!keys?.contactId) throw new Error('guardian has no contact');
    const contactId = keys.contactId;
    const sub = `sub-${guardianId}`;
    const [childA = '', childB = ''] = await db.transaction(async (tx) =>
      Promise.all(
        ['Asha', 'Bina'].map(async (label) => {
          const res = await insertChildIdentity(tx, {
            subject: sub,
            userId: guardianId,
            subjectContactId: contactId,
            label,
            actor: 'service:integration-test',
          });
          if (!res.ok) throw new Error(res.code);
          return res.row.id;
        }),
      ),
    );

    profileA = await liveItem(SEEKER, guardianId, YEAR - 13);
    profileB = await liveItem(SEEKER, guardianId, YEAR - 12);
    guardianProfile = await liveItem(SEEKER, guardianId);
    await linkToChild(profileA, contactId, childA);
    await linkToChild(profileB, contactId, childB);
    [jobA, jobB, jobG] = await Promise.all([1, 2, 3].map(() => liveItem(PROVIDER, employerId)));

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(actions_routes, { prefix: '/api/v1/actions' });
    await app.register(network_routes, { prefix: '/api/v1/network' });
    await app.listen({ port: Number(new URL(instanceUrl).port), host: '127.0.0.1' });

    const [owner] = await findIdentitiesBySubject(sub);
    if (owner?.role !== 'owner') throw new Error('guardian has no owner row');
    guardianHeaders = await session(sub, owner.id);
    headersA = await session(sub, childA);
    headersB = await session(sub, childB);

    const g = await inject('POST', '/api/v1/actions', guardianHeaders, createBody(guardianProfile, jobG));
    expect(g.statusCode, g.body).toBe(201);
    actionG = g.json().action_id;
    const a = await approved('POST', '/api/v1/actions', headersA, createBody(profileA, jobA));
    expect(a.statusCode, a.body).toBe(201);
    actionA = a.json().action_id;
    const b = await approved('POST', '/api/v1/actions', headersB, createBody(profileB, jobB));
    expect(b.statusCode, b.body).toBe(201);
    actionB = b.json().action_id;
  });

  afterAll(async () => {
    schemaCache.cleanup();
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (accountIds.length > 0) {
      const owned = db.select({ id: items.item_id }).from(items).where(inArray(items.created_by, accountIds));
      await db.delete(item_actions).where(inArray(item_actions.source_item_owner, accountIds));
      await db.delete(profile_contact).where(inArray(profile_contact.itemId, owned));
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
      await db.delete(items).where(inArray(items.created_by, accountIds));
      await db.delete(user_identities).where(and(inArray(user_identities.userId, accountIds), eq(user_identities.role, 'child')));
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
  });

  describe('GET /actions and GET /actions/{action_id}', () => {
    it("a child lists only its own profile's actions", async () => {
      const a = await inject('GET', '/api/v1/actions', headersA);
      expect(a.statusCode, a.body).toBe(200);
      expect(actionIdsOf(a.body)).toEqual([actionA]);
      const b = await inject('GET', '/api/v1/actions', headersB);
      expect(actionIdsOf(b.body)).toEqual([actionB]);
    });

    it("naming a sibling's or the guardian's profile in item_ids is 404", async () => {
      for (const id of [profileB, guardianProfile]) {
        const res = await inject('GET', `/api/v1/actions?item_ids=${id}`, headersA);
        expect(res.statusCode, res.body).toBe(404);
      }
    });

    it("a sibling's and the guardian's actions are 404 to a child; its own reads", async () => {
      expect((await inject('GET', `/api/v1/actions/${actionB}`, headersA)).statusCode).toBe(404);
      expect((await inject('GET', `/api/v1/actions/${actionG}`, headersA)).statusCode).toBe(404);
      const own = await inject('GET', `/api/v1/actions/${actionA}`, headersA);
      expect(own.statusCode, own.body).toBe(200);
      expect(own.json().action_id).toBe(actionA);
    });

    it('a contact reveal needs the guardian; a plain read does not', async () => {
      const res = await inject('GET', `/api/v1/actions/${actionA}?reveal=contact`, headersA);
      expect(res.statusCode, res.body).toBe(428);
    });

    it("a sibling's action is 404 to a reveal, and the guardian is sent no code", async () => {
      await refusedUnasked('GET', `/api/v1/actions/${actionB}?reveal=contact`, headersA);
    });

    it('the guardian still sees every action of the account', async () => {
      const res = await inject('GET', '/api/v1/actions', guardianHeaders);
      expect(actionIdsOf(res.body)).toEqual([actionA, actionB, actionG].sort());
    });
  });

  describe('POST /actions', () => {
    it('needs the guardian code', async () => {
      const res = await inject('POST', '/api/v1/actions', headersA, createBody(profileA, jobB));
      expect(res.statusCode, res.body).toBe(428);
      expect(res.json().error).toBe('GUARDIAN_OTP_REQUIRED');
    });

    it("one guardian code carries a minor's action: the action gate asks for no second one", async () => {
      const job = await liveItem(PROVIDER, employerId);
      const issue = vi.spyOn(guardianOtp, 'issueGuardianOtp');
      const res = await approved('POST', '/api/v1/actions', headersA, createBody(profileA, job));
      expect(res.statusCode, res.body).toBe(201);
      expect(issue).toHaveBeenCalledTimes(1);
      expect(issue.mock.calls[0]?.[0].scope).toMatch(/^sw:/);
      issue.mockRestore();
    });

    it("refuses a sibling's or the guardian's profile as the source", async () => {
      for (const source of [profileB, guardianProfile]) {
        const res = await refusedUnasked('POST', '/api/v1/actions', headersA, createBody(source, jobB));
        expect(res.json().error).toBe('ITEM_NOT_FOUND');
      }
    });
  });

  describe('POST /actions/{action_id}/status and /actions/status-changes', () => {
    it("refuses a sibling's and the guardian's actions", async () => {
      for (const id of [actionB, actionG, randomUUID()]) {
        const res = await refusedUnasked('POST', `/api/v1/actions/${id}/status`, headersA, { action_status: 'cancelled' });
        expect(res.json().error).toBe('ACTION_NOT_FOUND');
      }
      const batch = await approved('POST', '/api/v1/actions/status-changes', headersA, [
        { action_id: actionB, action_status: 'cancelled' },
        { action_id: actionG, action_status: 'cancelled' },
      ]);
      expect(batch.statusCode, batch.body).toBe(200);
      expect(batch.json().results.map((r: { status: string }) => r.status)).toEqual(['error', 'error']);
      expect(await statusOf(actionB)).not.toBe('cancelled');
      expect(await statusOf(actionG)).not.toBe('cancelled');
    });

    it("a code for one of the child's actions is refused on another, and still works on its own", async () => {
      const [jobX, jobY] = await Promise.all([1, 2].map(() => liveItem(PROVIDER, employerId)));
      const x = await approved('POST', '/api/v1/actions', headersA, createBody(profileA, jobX ?? ''));
      const y = await approved('POST', '/api/v1/actions', headersA, createBody(profileA, jobY ?? ''));
      expect([x.statusCode, y.statusCode]).toEqual([201, 201]);
      const actionX: string = x.json().action_id;
      const actionY: string = y.json().action_id;
      const cancel = { action_status: 'cancelled' };

      const sent = await redis.keys('guardian_otp:crl:*');
      if (sent.length > 0) await redis.del(...sent);
      const asked = await inject('POST', `/api/v1/actions/${actionX}/status`, headersA, cancel);
      expect(asked.statusCode, asked.body).toBe(428);

      const replay = await inject(
        'POST',
        `/api/v1/actions/${actionY}/status`,
        { ...headersA, 'x-guardian-otp': TEST_OTP },
        cancel,
      );
      expect(replay.statusCode, replay.body).toBe(403);
      expect(replay.json().error).toBe('GUARDIAN_OTP_INVALID');
      expect(await statusOf(actionY)).not.toBe('cancelled');

      const own = await inject(
        'POST',
        `/api/v1/actions/${actionX}/status`,
        { ...headersA, 'x-guardian-otp': TEST_OTP },
        cancel,
      );
      expect(own.statusCode, own.body).toBe(200);
      expect(await statusOf(actionX)).toBe('cancelled');
    });

    it('a child cancels its own application once the guardian approves', async () => {
      const res = await approved('POST', `/api/v1/actions/${actionA}/status`, headersA, { action_status: 'cancelled' });
      expect(res.statusCode, res.body).toBe(200);
      expect(await statusOf(actionA)).toBe('cancelled');
    });
  });
});

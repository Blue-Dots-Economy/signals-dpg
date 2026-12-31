/**
 * #1101, #1178 — `POST /api/v1/actions`, `PATCH /api/v1/actions/{action_id}`
 * and `PATCH /api/v1/actions` (and the deprecated POST status routes) against real Postgres and
 * Redis, a loopback JWKS, a fake OPA and a real `sid` browser session. The app
 * listens on API_PORT because a create relays to this instance's
 * `/network/action/perform` over HTTP.
 *
 * Needs SERVED_DOMAINS to serve blue_dot seeker and provider, and API_DOMAIN to
 * name the listening port (the blue_dot example instance URL), e.g.
 *   SERVED_DOMAINS=blue_dot/seeker,blue_dot/provider API_DOMAIN=http://localhost:2742
 *   pnpm --filter api test:integration src/routes/v1/action/__tests__/actions_write.integration.test.ts
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

const { sentOtps } = vi.hoisted(() => ({ sentOtps: [] as string[] }));
vi.mock('@/utils/notificationClient', () => ({
  getNotificationClient: () => ({
    send: async (event: { variables?: { message?: string } }) => {
      if (event.variables?.message) sentOtps.push(event.variables.message);
      return { ok: true, status: 202, body: { notification_event_id: 'ne', correlation_id: 'c' } };
    },
  }),
}));
vi.mock('@/notifications/notify_actions', () => ({ dispatchActionNotifications: async () => {} }));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const served = (process.env.SERVED_DOMAINS ?? '').split(',');
const can_run = Boolean(pg_url) && served.includes('blue_dot/seeker') && served.includes('blue_dot/provider');
const describeIf = can_run ? describe : describe.skip;

const NETWORK = 'blue_dot';
const SEEKER = { domain: 'seeker', type: 'profile_1.0' };
const PROVIDER = { domain: 'provider', type: 'job_posting_1.0' };
const ACTION_TYPE = 'apply';

const run = randomUUID().slice(0, 8);
const SERVICE_CLIENT = `axw-svc-${run}`;
const PORTAL_CLIENT = `axw-portal-${run}`;
const KID = 'actions-write-test-key';

const { privateKey, publicKey } = await generateKeyPair('RS256');
const jwk: JWK = { ...(await exportJWK(publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
const jwksServer: Server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
const address = jwksServer.address();
if (address === null || typeof address === 'string') throw new Error('JWKS server has no port');
const baseUrl = `http://127.0.0.1:${address.port}`;

const deniedCapabilities = new Set<string>();
const orgTree = new Map<string, { parent: string | null; type: string; ancestors: string[] }>();
let treeDown = false;
const opaServer: Server = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/v1/data/org_tree/')) {
    if (treeDown) {
      res.writeHead(500);
      res.end();
      return;
    }
    const node = orgTree.get(decodeURIComponent(req.url.slice('/v1/data/org_tree/'.length)));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(node ? { result: node } : {}));
    return;
  }
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const capability: unknown = JSON.parse(body)?.input?.capability;
    const allow = !(typeof capability === 'string' && deniedCapabilities.has(capability));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: { allow, reasons: allow ? [] : ['not held'], mode: 'enforce' } }));
  });
});
await new Promise<void>((resolve) => opaServer.listen(0, '127.0.0.1', resolve));
const opaAddress = opaServer.address();
if (opaAddress === null || typeof opaAddress === 'string') throw new Error('OPA server has no port');

process.env.KEYCLOAK_BASE_URL = baseUrl;
process.env.KEYCLOAK_INTERNAL_BASE_URL = baseUrl;
process.env.KEYCLOAK_SERVICE_CLIENT_IDS = SERVICE_CLIENT;
process.env.KEYCLOAK_FORWARDED_CLIENTS = `${PORTAL_CLIENT}:${SERVICE_CLIENT}`;
process.env.ACTING_ORG_SOURCE = 'header';
process.env.OPA_URL = `http://127.0.0.1:${opaAddress.port}`;

const { db } = await import('@api/db/postgres/drizzle_config');
const { member, organization } = await import('@api/db/postgres/schema/auth');
const { consent_record, profile_contact, users } = await import('@api/db/postgres/schema');
const database = await import('@dpg/database');
const { items, item_actions } = database;
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount } = await import('@/services/accounts/account_store');
const { setAccountAge } = await import('@/services/account_age');
const { createSession } = await import('@/services/auth/browser_session');
const { keycloakConfig, apiConfig, getCurrentApiBaseUrl } = await import('@/config');
const { default: actions_routes } = await import('../actions_routes');
const { default: action_routes } = await import('../action_routes');
const { default: network_routes } = await import('../../network/network_routes');
const { registerRouteAccess } = await import('@/plugins/route_access');

const orgIds: string[] = [];
const accountIds: string[] = [];
let app: FastifyInstance;
let aggA = '';
let aggB = '';
let serviceOrg = '';
let instanceUrl = '';

/** The coordinator every org call in this suite is for, unless it is an owner's login. */
const COORDINATOR = randomUUID();

const seedOrg = async (slug: string, type: string) => {
  const id = randomUUID();
  orgTree.set(id, { parent: null, type, ancestors: [] });
  // An aggregator org has no row here: aggregator-dpg owns it.
  if (type !== 'network_service') return id;
  await db.insert(organization).values({ id, name: slug, slug, createdAt: new Date(), type });
  orgIds.push(id);
  return id;
};

const mint = (claims: Record<string, unknown>, aud: string[], sub = `kc-${run}`) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(keycloakConfig.issuer)
    .setSubject(sub)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

type Caller = Record<string, string>;

const asService = async (org: string): Promise<Caller> => ({
  authorization: `Bearer ${await mint({ azp: SERVICE_CLIENT }, ['account'])}`,
  'x-acting-org-id': org,
  ...(org === serviceOrg ? {} : { 'x-acting-coordinator-id': COORDINATOR }),
});

const ownerSession = async (accountId: string): Promise<Caller> => {
  const sid = randomBytes(16).toString('hex');
  const csrf = randomBytes(16).toString('hex');
  const accessToken = await mint(
    {
      azp: 'signals-ui',
      realm_access: { roles: ['signals_participant'] },
      email: `seed-${accountId}@signals.local`,
      email_verified: true,
    },
    ['signals-ui'],
    `sub-${accountId}`,
  );
  const now = Date.now();
  await createSession(sid, {
    accessToken,
    refreshToken: 'unused',
    accessTokenExp: now + 5 * 60_000,
    refreshTokenExp: now + 60 * 60_000,
    csrfToken: csrf,
    appOrigin: 'http://localhost:5173',
    createdAt: now,
  });
  return { cookie: `sid=${sid}`, 'x-csrf-token': csrf };
};

const asCoordinator = async (org: string, coordinator = COORDINATOR): Promise<Caller> => ({
  authorization: `Bearer ${await mint(
    { azp: PORTAL_CLIENT, user_id: coordinator, signals_acting_orgs: [org], roles: ['coordinator'] },
    ['aggregator-api', 'signals-api'],
  )}`,
});
/** The org owner's login: no `user_id` claim, so it reaches the org and those below it. */
const asOrgOwner = async (org: string): Promise<Caller> => ({
  authorization: `Bearer ${await mint(
    { azp: PORTAL_CLIENT, signals_acting_orgs: [org], roles: ['org_admin'] },
    ['aggregator-api', 'signals-api'],
  )}`,
});

const participant = async (age = 30) => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'participant', account: { age } });
  accountIds.push(id);
  return id;
};

const liveItem = async (
  kind: typeof SEEKER,
  owner: string,
  opts: { custodian?: string; birthYear?: number } = {},
) => {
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
    custodian_org_id: opts.custodian ?? null,
    custodian_coordinator_id: opts.custodian ? COORDINATOR : null,
    subject_birth_year: opts.birthYear ?? null,
    lifecycle_status: 'live',
  });
  return id;
};

const ack = { acknowledged: true, version: 1 };

const createBody = (sourceId: string, targetId: string, extra: Record<string, unknown> = {}) => ({
  action_type: ACTION_TYPE,
  source_item: { item_network: NETWORK, item_domain: SEEKER.domain, item_type: SEEKER.type, item_id: sourceId },
  target_item: {
    item_network: NETWORK,
    item_domain: PROVIDER.domain,
    item_type: PROVIDER.type,
    item_id: targetId,
    item_instance_url: instanceUrl,
  },
  consent: ack,
  ...extra,
});

const create = (headers: Caller, payload: unknown, extra: Caller = {}) =>
  app.inject({ method: 'POST', url: '/api/v1/actions', headers: { ...headers, ...extra }, payload: JSON.stringify(payload), });

const changeStatus = (headers: Caller, actionId: string, payload: unknown, extra: Caller = {}) =>
  app.inject({
    method: 'PATCH',
    url: `/api/v1/actions/${actionId}`,
    headers: { 'content-type': 'application/merge-patch+json', ...headers, ...extra },
    payload: JSON.stringify(payload),
  });

const actionRow = async (actionId: string) => {
  const [row] = await db
    .select()
    .from(item_actions)
    .where(and(eq(item_actions.partition_network, NETWORK), eq(item_actions.action_id, actionId)));
  return row;
};

const actionsFrom = async (sourceId: string) =>
  db
    .select({ action_id: item_actions.action_id })
    .from(item_actions)
    .where(and(eq(item_actions.partition_network, NETWORK), eq(item_actions.source_item_id, sourceId)));

/** A participant named on the profile (#1208), linked as `profile_contact` on their sign-in contact. */
const namedOn = async (itemId: string, kind: typeof SEEKER) => {
  const person = await participant();
  const [user] = await db.select({ contactId: users.contactId }).from(users).where(eq(users.id, person));
  if (!user?.contactId) throw new Error('seeded participant has no contact');
  await db.insert(profile_contact).values({
    itemId,
    itemNetwork: NETWORK,
    itemDomain: kind.domain,
    itemType: kind.type,
    contactId: user.contactId,
    role: 'hiring_manager',
    createdBy: 'service:integration-test',
  });
  return person;
};

/** A seeker's open application to a fresh job posting, made by its owner through X1. */
const openApplication = async () => {
  const seeker = await participant();
  const employer = await participant();
  const sourceId = await liveItem(SEEKER, seeker);
  const targetId = await liveItem(PROVIDER, employer, { custodian: aggA });
  const res = await create({ ...(await ownerSession(seeker)), 'content-type': 'application/json' }, createBody(sourceId, targetId));
  expect(res.statusCode, res.body).toBe(201);
  return { seeker, employer, sourceId, targetId, actionId: res.json().action_id as string };
};

describeIf('POST /actions, PATCH /actions/{id}, PATCH /actions (integration, #1101, #1178)', () => {
  beforeAll(async () => {
    instanceUrl = getCurrentApiBaseUrl();
    const serviceAccountId = randomUUID();
    await seedAccount(serviceAccountId, { accountType: 'service' });
    accountIds.push(serviceAccountId);
    serviceOrg = await seedOrg(SERVICE_CLIENT, 'network_service');
    await db.insert(member).values({
      id: `mem_${randomUUID()}`,
      organizationId: serviceOrg,
      userId: serviceAccountId,
      role: 'service',
      createdAt: new Date(),
    });
    aggA = await seedOrg(`axw-a-${run}`, 'aggregator');
    aggB = await seedOrg(`axw-b-${run}`, 'aggregator');

    await database.ensureItemPartition(db, NETWORK, SEEKER.domain);
    await database.ensureItemPartition(db, NETWORK, PROVIDER.domain);
    await database.ensureActionPartition(db, NETWORK, ACTION_TYPE);
    await database.ensureActionEventPartition(db, NETWORK, ACTION_TYPE);

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(actions_routes, { prefix: '/api/v1/actions' });
    await app.register(action_routes, { prefix: '/api/v1/action' });
    await app.register(network_routes, { prefix: '/api/v1/network' });
    await app.listen({ port: Number(new URL(instanceUrl).port), host: '127.0.0.1' });
  });

  beforeEach(() => {
    deniedCapabilities.clear();
    treeDown = false;
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (accountIds.length > 0) {
      await db.delete(item_actions).where(inArray(item_actions.source_item_owner, accountIds));
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
      await db.delete(items).where(inArray(items.created_by, accountIds));
    }
    if (orgIds.length > 0) await db.delete(member).where(inArray(member.organizationId, orgIds));
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
  });

  describe('POST /actions (X1)', () => {
    it('owner creates an action from their own profile: 201, Location, the action', async () => {
      const seeker = await participant();
      const employer = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, employer);
      const res = await create(
        { ...(await ownerSession(seeker)), 'content-type': 'application/json' },
        createBody(sourceId, targetId),
      );
      expect(res.statusCode, res.body).toBe(201);
      const json = res.json();
      expect(json).toMatchObject({
        action_type: ACTION_TYPE,
        action_status: expect.any(String),
        source_item_id: sourceId,
        target_item_id: targetId,
      });
      expect(json).not.toHaveProperty('results');
      expect(res.headers.location).toBe(`/api/v1/actions/${json.action_id}`);
      const row = await actionRow(json.action_id);
      expect(row).toMatchObject({ source_item_owner: seeker, performed_by_org_id: null, created_by: `account:${seeker}` });
    });

    it("owner acting from someone else's profile: 404 item_not_found problem", async () => {
      const seeker = await participant();
      const stranger = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await ownerSession(stranger)), 'content-type': 'application/json' },
        createBody(sourceId, targetId),
      );
      expect(res.statusCode, res.body).toBe(404);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.json()).toMatchObject({ code: 'item_not_found', error: 'ITEM_NOT_FOUND', status: 404 });
      expect(await actionsFrom(sourceId)).toHaveLength(0);
    });

    it('acting_as_user_id is refused: 400, nothing created', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker, { custodian: aggA });
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await asCoordinator(aggA)), 'content-type': 'application/json' },
        createBody(sourceId, targetId, { acting_as_user_id: seeker }),
      );
      expect(res.statusCode, res.body).toBe(400);
      expect(await actionsFrom(sourceId)).toHaveLength(0);
    });

    it('org acts for the person through custody of the source profile', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker, { custodian: aggA });
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await asCoordinator(aggA)), 'content-type': 'application/json' },
        createBody(sourceId, targetId),
      );
      expect(res.statusCode, res.body).toBe(201);
      const row = await actionRow(res.json().action_id);
      // The coordinator made it, not the paired service account.
      expect(row).toMatchObject({
        source_item_owner: seeker,
        performed_by_org_id: aggA,
        performed_by_coordinator_id: COORDINATOR,
        created_by: `account:${COORDINATOR}`,
        updated_by: `account:${COORDINATOR}`,
      });
    });

    it('org outside the custodian reach: 404, nothing created', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker, { custodian: aggA });
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await asCoordinator(aggB)), 'content-type': 'application/json' },
        createBody(sourceId, targetId),
      );
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json()).toMatchObject({ code: 'item_not_found' });
      expect(await actionsFrom(sourceId)).toHaveLength(0);
    });

    it('org tree unavailable: 503 permissions_unavailable', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker, { custodian: aggA });
      const targetId = await liveItem(PROVIDER, await participant());
      // A node lookup for aggB (not the custodian) needs the tree, which is down.
      treeDown = true;
      const res = await create(
        { ...(await asOrgOwner(aggB)), 'content-type': 'application/json' },
        createBody(sourceId, targetId),
      );
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json()).toMatchObject({ code: 'permissions_unavailable' });
    });

    it('coordinator without profiles.onboard: 403', async () => {
      deniedCapabilities.add('profiles.onboard');
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker, { custodian: aggA });
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await asCoordinator(aggA)), 'content-type': 'application/json' },
        createBody(sourceId, targetId),
      );
      expect(res.statusCode, res.body).toBe(403);
    });

    it('missing initiator consent: 422 consent_required', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const { consent: _omit, ...noConsent } = createBody(sourceId, targetId);
      const res = await create({ ...(await ownerSession(seeker)), 'content-type': 'application/json' }, noConsent);
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ code: 'consent_required' });
    });

    it('a second open action on the pair: 422 pair_cap_reached', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const owner = { ...(await ownerSession(seeker)), 'content-type': 'application/json' };
      expect((await create(owner, createBody(sourceId, targetId))).statusCode).toBe(201);
      const res = await create(owner, createBody(sourceId, targetId));
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ code: 'pair_cap_reached' });
    });

    it('Idempotency-Key: two concurrent requests with one key both answer the same 201, one action', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const owner = { ...(await ownerSession(seeker)), 'content-type': 'application/json' };
      const key = { 'idempotency-key': `axw-${randomUUID()}` };
      const [a, b] = await Promise.all([
        create(owner, createBody(sourceId, targetId), key),
        create(owner, createBody(sourceId, targetId), key),
      ]);
      expect(a.statusCode, a.body).toBe(201);
      expect(b.statusCode, b.body).toBe(201);
      expect(b.json()).toEqual(a.json());
      expect(await actionsFrom(sourceId)).toHaveLength(1);
    });

    it('Idempotency-Key: a retry replays the first 201 and creates nothing new', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const owner = { ...(await ownerSession(seeker)), 'content-type': 'application/json' };
      const key = { 'idempotency-key': `axw-${randomUUID()}` };
      const first = await create(owner, createBody(sourceId, targetId), key);
      expect(first.statusCode, first.body).toBe(201);
      const second = await create(owner, createBody(sourceId, targetId), key);
      expect(second.statusCode, second.body).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.json().action_id).toBe(first.json().action_id);
      expect(await actionsFrom(sourceId)).toHaveLength(1);
    });

    it('array body: 200 with per-item results, partial failure does not fail the batch', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const notMine = await liveItem(SEEKER, await participant());
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await ownerSession(seeker)), 'content-type': 'application/json' },
        [createBody(sourceId, targetId), createBody(notMine, targetId)],
      );
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
      expect(json.results[0]).toMatchObject({ index: 0, status: 'success', source_item_id: sourceId });
      expect(json.results[1]).toMatchObject({ index: 1, status: 'error', error: 'ITEM_NOT_FOUND', code: 'item_not_found' });
    });

    it('array over the batch maximum: 400 problem', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const body = Array.from({ length: apiConfig.bulk_max_items + 1 }, () => createBody(sourceId, targetId));
      const res = await create({ ...(await ownerSession(seeker)), 'content-type': 'application/json' }, body);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ code: 'bulk_limit_exceeded' });
    });

    it("a minor's profile on the org channel is blocked as today (minor_action_channel_blocked)", async () => {
      const guardian = await participant(40);
      const minorItem = await liveItem(SEEKER, guardian, {
        custodian: aggA,
        birthYear: new Date().getUTCFullYear() - 11,
      });
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await asCoordinator(aggA)), 'content-type': 'application/json' },
        createBody(minorItem, targetId),
      );
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ code: 'minor_action_channel_blocked' });
      expect(await actionsFrom(minorItem)).toHaveLength(0);
    });

    it("a guardian's batch from minors' profiles takes one guardian OTP, as today", async () => {
      const guardian = await participant(40);
      const birthYear = new Date().getUTCFullYear() - 11;
      const minorA = await liveItem(SEEKER, guardian, { birthYear });
      const minorB = await liveItem(SEEKER, guardian, { birthYear });
      const targetId = await liveItem(PROVIDER, await participant());
      const owner = { ...(await ownerSession(guardian)), 'content-type': 'application/json' };
      const sentBefore = sentOtps.length;
      const challenge = await create(owner, [createBody(minorA, targetId), createBody(minorB, targetId)]);
      expect(challenge.statusCode, challenge.body).toBe(200);
      expect(challenge.json().results.map((r: { error?: string }) => r.error)).toEqual([
        'GUARDIAN_OTP_REQUIRED',
        'GUARDIAN_OTP_REQUIRED',
      ]);
      expect(sentOtps).toHaveLength(sentBefore + 1);
      const otp = sentOtps.at(-1);
      const confirmed = await create(owner, [
        createBody(minorA, targetId, { guardian_otp: otp }),
        createBody(minorB, targetId, { guardian_otp: otp }),
      ]);
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      expect(confirmed.json().summary).toEqual({ total: 2, succeeded: 2, failed: 0 });
    });

    it("a guardian's single action from a minor's profile: 422 guardian_otp_required with sent_to", async () => {
      const guardian = await participant(40);
      const minorItem = await liveItem(SEEKER, guardian, { birthYear: new Date().getUTCFullYear() - 11 });
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await create(
        { ...(await ownerSession(guardian)), 'content-type': 'application/json' },
        createBody(minorItem, targetId),
      );
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ code: 'guardian_otp_required', sent_to: expect.any(String) });
    });
  });

  describe('PATCH /actions/{action_id}', () => {
    it('coordinator without profiles.onboard: 403', async () => {
      const { actionId } = await openApplication();
      deniedCapabilities.add('profiles.onboard');
      const res = await changeStatus(await asCoordinator(aggA), actionId, { status: 'rejected' });
      expect(res.statusCode, res.body).toBe(403);
      expect((await actionRow(actionId))?.action_status).not.toBe('rejected');
    });

    it("an org may not act for a minor's side, but the posting side still answers a minor's application", async () => {
      const guardian = await participant(40);
      const minorItem = await liveItem(SEEKER, guardian, {
        custodian: aggA,
        birthYear: new Date().getUTCFullYear() - 11,
      });
      const targetId = await liveItem(PROVIDER, await participant(), { custodian: aggA });
      const owner = { ...(await ownerSession(guardian)), 'content-type': 'application/json' };
      const challenge = await create(owner, createBody(minorItem, targetId));
      expect(challenge.statusCode, challenge.body).toBe(422);
      const made = await create(owner, createBody(minorItem, targetId, { guardian_otp: sentOtps.at(-1) }));
      expect(made.statusCode, made.body).toBe(201);
      const actionId: string = made.json().action_id;
      const org = await asCoordinator(aggA);
      // The org withdrawing for the minor: refused, nothing changed.
      const cancel = await changeStatus(org, actionId, { status: 'cancelled' });
      expect(cancel.statusCode, cancel.body).toBe(422);
      expect(cancel.json()).toMatchObject({ code: 'minor_action_channel_blocked' });
      expect((await actionRow(actionId))?.update_count).toBe(0);
      // The org answering for the job posting the minor applied to: allowed.
      const reject = await changeStatus(org, actionId, { status: 'rejected' });
      expect(reject.statusCode, reject.body).toBe(200);
      expect((await actionRow(actionId))?.action_status).toBe('rejected');
    });

    it('an org may not act for a side whose owner has unknown age', async () => {
      const unknownAge = randomUUID();
      await seedAccount(unknownAge, { accountType: 'participant' });
      accountIds.push(unknownAge);
      const sourceId = await liveItem(SEEKER, unknownAge, { custodian: aggA });
      const targetId = await liveItem(PROVIDER, await participant());
      // The owner of unknown age may act in the app.
      const made = await create(
        { ...(await ownerSession(unknownAge)), 'content-type': 'application/json' },
        createBody(sourceId, targetId),
      );
      expect(made.statusCode, made.body).toBe(201);
      const actionId: string = made.json().action_id;
      // The org withdrawing for them: refused (gate reason age_unknown), nothing changed.
      const cancel = await changeStatus(await asCoordinator(aggA), actionId, { status: 'cancelled' });
      expect(cancel.statusCode, cancel.body).toBe(422);
      expect(cancel.json()).toMatchObject({ code: 'minor_action_channel_blocked' });
      expect(await actionRow(actionId)).toMatchObject({ action_status: made.json().action_status, update_count: 0 });
    });

    it('acting_as_user_id is refused: 400, nothing changed', async () => {
      const { employer, actionId } = await openApplication();
      const res = await changeStatus(await asCoordinator(aggA), actionId, {
        status: 'rejected',
        acting_as_user_id: employer,
      });
      expect(res.statusCode, res.body).toBe(400);
      expect((await actionRow(actionId))?.update_count).toBe(0);
    });

    it('target owner accepts with consent: 200, status changed', async () => {
      const { employer, actionId } = await openApplication();
      const res = await changeStatus(await ownerSession(employer), actionId, {
        status: 'accepted',
        consent: ack,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ action_id: actionId, action_status: 'accepted', update_count: 1 });
      expect((await actionRow(actionId))?.action_status).toBe('accepted');
    });

    it('accept without consent: 422 consent_required', async () => {
      const { employer, actionId } = await openApplication();
      const res = await changeStatus(await ownerSession(employer), actionId, { status: 'accepted' });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ code: 'consent_required' });
    });

    it('org with custody of the target profile answers for its owner', async () => {
      const { actionId } = await openApplication();
      const res = await changeStatus(await asCoordinator(aggA), actionId, { status: 'rejected' });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ action_status: 'rejected' });
    });

    it('org without custody of either side: 404 action_not_found', async () => {
      const { actionId } = await openApplication();
      const res = await changeStatus(await asCoordinator(aggB), actionId, { status: 'rejected' });
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json()).toMatchObject({ code: 'action_not_found' });
    });

    it('source owner withdraws; the source owner accepting is an invalid transition', async () => {
      const { seeker, actionId } = await openApplication();
      const owner = await ownerSession(seeker);
      const accept = await changeStatus(owner, actionId, { status: 'accepted', consent: ack });
      expect(accept.statusCode, accept.body).toBe(409);
      expect(accept.json()).toMatchObject({ code: 'invalid_status_transition' });
      const cancel = await changeStatus(owner, actionId, { status: 'cancelled' });
      expect(cancel.statusCode, cancel.body).toBe(200);
      expect(cancel.json()).toMatchObject({ action_status: 'cancelled' });
    });

    it('takes only the statuses the network defines, in their order (#1304)', async () => {
      const { employer, actionId } = await openApplication();
      const owner = await ownerSession(employer);
      const change = (status: string) => changeStatus(owner, actionId, { status, consent: ack });
      const refused = async (status: string, httpStatus: number, code: string) => {
        const before = await actionRow(actionId);
        const res = await change(status);
        expect(res.statusCode, `${status}: ${res.body}`).toBe(httpStatus);
        expect(res.json()).toMatchObject({ code });
        expect(await actionRow(actionId)).toEqual(before);
      };

      await refused('banana', 422, 'action_status_unknown');
      await refused('completed', 409, 'invalid_status_transition');
      expect((await change('accepted')).statusCode).toBe(200);
      for (const status of ['created', 'rejected', 'accepted']) await refused(status, 409, 'invalid_status_transition');
      expect((await change('completed')).statusCode).toBe(200);
      for (const status of ['created', 'accepted', 'rejected']) await refused(status, 409, 'invalid_status_transition');
    });

    it('a person named on the job posting answers the application as its owner, recorded as them', async () => {
      const { employer, targetId, actionId } = await openApplication();
      const hiringManager = await namedOn(targetId, PROVIDER);
      const res = await changeStatus(await ownerSession(hiringManager), actionId, { status: 'rejected' });
      expect(res.statusCode, res.body).toBe(200);
      const row = await actionRow(actionId);
      expect(row?.action_status).toBe('rejected');
      expect(row?.target_item_owner).toBe(employer);
      expect(row?.updated_by).toBe(`account:${hiringManager}`);
    });

    it('a person named on a minor\'s profile, or on the other side only, cannot answer', async () => {
      const { sourceId, actionId } = await openApplication();
      const namedOnSeeker = await namedOn(sourceId, SEEKER);
      // The seeker side's own answer: like its owner, it may not answer as the receiver.
      const res = await changeStatus(await ownerSession(namedOnSeeker), actionId, { status: 'rejected' });
      expect(res.statusCode, res.body).toBe(409);
      expect((await actionRow(actionId))?.action_status).not.toBe('rejected');

      const seeker = await participant();
      const employer = await participant();
      const src = await liveItem(SEEKER, seeker);
      const minorPosting = await liveItem(PROVIDER, employer, { birthYear: new Date().getUTCFullYear() - 10 });
      const created = await create({ ...(await ownerSession(seeker)), 'content-type': 'application/json' }, createBody(src, minorPosting));
      expect(created.statusCode, created.body).toBe(201);
      const named = await namedOn(minorPosting, PROVIDER);
      const refused = await changeStatus(await ownerSession(named), created.json().action_id, { status: 'rejected' });
      expect(refused.statusCode, refused.body).toBe(404);
    });

    it('a person named on a profile starts an action from it: the owner\'s action, created by them', async () => {
      const seeker = await participant();
      const employer = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, employer);
      const named = await namedOn(sourceId, SEEKER);
      const res = await create({ ...(await ownerSession(named)), 'content-type': 'application/json' }, createBody(sourceId, targetId));
      expect(res.statusCode, res.body).toBe(201);
      const row = await actionRow(res.json().action_id);
      expect(row).toMatchObject({ source_item_owner: seeker, performed_by_org_id: null, created_by: `account:${named}` });
      // The action consent stays on the owner's record; the named contact is who acknowledged it.
      const consents = await db
        .select({ userId: consent_record.userId, actor: consent_record.actorAccountId })
        .from(consent_record)
        .where(eq(consent_record.actionId, res.json().action_id));
      expect(consents).toEqual([{ userId: seeker, actor: named }]);
    });

    it('a stranger, a removed contact, a retired profile and a minor\'s profile cannot start one', async () => {
      const employer = await participant();
      const targetId = await liveItem(PROVIDER, employer);
      const refused = async (sourceId: string, who: string) => {
        const res = await create({ ...(await ownerSession(who)), 'content-type': 'application/json' }, createBody(sourceId, targetId));
        expect(res.statusCode, res.body).toBe(404);
        expect(await actionsFrom(sourceId)).toEqual([]);
      };

      const strangerSource = await liveItem(SEEKER, await participant());
      await refused(strangerSource, await participant());

      const removedSource = await liveItem(SEEKER, await participant());
      const removed = await namedOn(removedSource, SEEKER);
      await db.delete(profile_contact).where(eq(profile_contact.itemId, removedSource));
      await refused(removedSource, removed);

      const retiredSource = await liveItem(SEEKER, await participant());
      const onRetired = await namedOn(retiredSource, SEEKER);
      await db.update(items).set({ lifecycle_status: 'retired' }).where(eq(items.item_id, retiredSource));
      await refused(retiredSource, onRetired);

      const minorSource = await liveItem(SEEKER, await participant(), { birthYear: new Date().getUTCFullYear() - 15 });
      await refused(minorSource, await namedOn(minorSource, SEEKER));
    });

    it('a stranger: 404 action_not_found', async () => {
      const { actionId } = await openApplication();
      const res = await changeStatus(await ownerSession(await participant()), actionId, { status: 'rejected' });
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json()).toMatchObject({ code: 'action_not_found' });
    });

    it('Idempotency-Key: a retry replays the first 200 and changes nothing more', async () => {
      const { employer, actionId } = await openApplication();
      const owner = await ownerSession(employer);
      const key = { 'idempotency-key': `axw-${randomUUID()}` };
      const first = await changeStatus(owner, actionId, { status: 'rejected' }, key);
      expect(first.statusCode, first.body).toBe(200);
      const second = await changeStatus(owner, actionId, { status: 'rejected' }, key);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect((await actionRow(actionId))?.update_count).toBe(1);
    });
  });

  describe('PATCH /actions', () => {
    it('per-item results: one changed, one not found', async () => {
      const { employer, actionId } = await openApplication();
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/actions',
        headers: { ...(await ownerSession(employer)), 'content-type': 'application/json' },
        payload: JSON.stringify([
          { action_id: actionId, status: 'rejected' },
          { action_id: randomUUID(), status: 'rejected' },
        ]),
      });
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
      expect(json.results[0]).toMatchObject({ status: 'success', action_id: actionId, action_status: 'rejected' });
      expect(json.results[1]).toMatchObject({ status: 'error', code: 'action_not_found' });
    });
    const statusChanges = (headers: Caller, payload: unknown) =>
      app.inject({
        method: 'PATCH',
        url: '/api/v1/actions',
        headers: { ...headers, 'content-type': 'application/json' },
        payload: JSON.stringify(payload),
      });

    it("the minor gate applies per entry, to the side the org acts for", async () => {
      const guardian = await participant(40);
      const minorItem = await liveItem(SEEKER, guardian, {
        custodian: aggA,
        birthYear: new Date().getUTCFullYear() - 11,
      });
      const targetId = await liveItem(PROVIDER, await participant(), { custodian: aggA });
      const owner = { ...(await ownerSession(guardian)), 'content-type': 'application/json' };
      expect((await create(owner, createBody(minorItem, targetId))).statusCode).toBe(422);
      const made = await create(owner, createBody(minorItem, targetId, { guardian_otp: sentOtps.at(-1) }));
      expect(made.statusCode, made.body).toBe(201);
      const minorAction: string = made.json().action_id;
      const { actionId: adultAction } = await openApplication();

      const res = await statusChanges(await asCoordinator(aggA), [
        { action_id: minorAction, status: 'cancelled' },
        { action_id: adultAction, status: 'rejected' },
      ]);
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
      expect(json.results[0]).toMatchObject({ index: 0, status: 'error', code: 'minor_action_channel_blocked' });
      expect(json.results[1]).toMatchObject({ index: 1, status: 'success', action_status: 'rejected' });
      expect((await actionRow(minorAction))?.update_count).toBe(0);
    });

    it('coordinator without profiles.onboard: 403, nothing changed', async () => {
      deniedCapabilities.add('profiles.onboard');
      const { actionId } = await openApplication();
      const res = await statusChanges(await asCoordinator(aggA), [{ action_id: actionId, status: 'rejected' }]);
      expect(res.statusCode, res.body).toBe(403);
      expect((await actionRow(actionId))?.update_count).toBe(0);
    });

    it('an entry with a stale version fails action_conflict; the others still run', async () => {
      const { actionId } = await openApplication();
      const other = await openApplication();
      const version = (await actionRow(actionId))?.version;
      const res = await statusChanges(await asCoordinator(aggA), [
        { action_id: actionId, status: 'rejected', version: (version ?? 0) + 5 },
        { action_id: other.actionId, status: 'rejected', version: (await actionRow(other.actionId))?.version },
      ]);
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.results[0]).toMatchObject({ index: 0, status: 'error', code: 'action_conflict' });
      expect(json.results[1]).toMatchObject({ index: 1, status: 'success', version: expect.any(Number) });
      expect((await actionRow(actionId))?.update_count).toBe(0);
    });

    it('an entry carrying acting_as_user_id fails invalid_payload; the others still run', async () => {
      const { employer, actionId } = await openApplication();
      const other = await openApplication();
      const res = await statusChanges(await asCoordinator(aggA), [
        { action_id: actionId, status: 'rejected', acting_as_user_id: employer },
        { action_id: other.actionId, status: 'rejected' },
      ]);
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.results[0]).toMatchObject({ index: 0, status: 'error', code: 'invalid_payload' });
      expect(json.results[1]).toMatchObject({ index: 1, status: 'success' });
      expect((await actionRow(actionId))?.update_count).toBe(0);
    });
  });

  describe('old routes', () => {
    it('POST /actions/{id}/status and /actions/status-changes still change a status, with Deprecation and Sunset', async () => {
      const { employer, actionId } = await openApplication();
      const owner = { ...(await ownerSession(employer)), 'content-type': 'application/json' };
      const one = await app.inject({
        method: 'POST',
        url: `/api/v1/actions/${actionId}/status`,
        headers: owner,
        payload: JSON.stringify({ action_status: 'accepted', consent: ack }),
      });
      expect(one.statusCode, one.body).toBe(200);
      expect(one.json()).toEqual({ action_id: actionId, action_type: expect.any(String), action_status: 'accepted', update_count: 1 });
      expect(one.headers.deprecation).toMatch(/^@\d+$/);
      expect(one.headers.link).toContain('/api/v1/actions/{action_id}');

      const batch = await app.inject({
        method: 'POST',
        url: '/api/v1/actions/status-changes',
        headers: owner,
        payload: JSON.stringify([{ action_id: actionId, action_status: 'completed', consent: ack }]),
      });
      expect(batch.statusCode, batch.body).toBe(200);
      expect(batch.json().results[0]).toMatchObject({ status: 'success', action_status: 'completed' });
      expect(batch.headers.sunset).toEqual(expect.any(String));
    });

    it('POST /action/perform still answers the bulk envelope for a service caller acting for a user, with Deprecation and Sunset', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/action/perform',
        headers: { ...(await asService(serviceOrg)), 'content-type': 'application/json' },
        payload: JSON.stringify({ ...createBody(sourceId, targetId), requirements_snapshot: {}, acting_as_user_id: seeker }),
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().summary).toEqual({ total: 1, succeeded: 1, failed: 0 });
      expect(res.headers.deprecation).toMatch(/^@\d+$/);
      expect(res.headers.sunset).toEqual(expect.any(String));
      expect(String(res.headers.link)).toContain('</api/v1/actions>; rel="successor-version"');
    });

    it('POST /action/perform refuses a browser session: 403 service_caller_required, nothing created', async () => {
      const seeker = await participant();
      const sourceId = await liveItem(SEEKER, seeker);
      const targetId = await liveItem(PROVIDER, await participant());
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/action/perform',
        headers: { ...(await ownerSession(seeker)), 'content-type': 'application/json' },
        payload: JSON.stringify({ ...createBody(sourceId, targetId), requirements_snapshot: {} }),
      });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: 'service_caller_required' });
      expect(await actionsFrom(sourceId)).toHaveLength(0);
    });
  });
});

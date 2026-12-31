/**
 * #1102: `GET /api/v1/actions` (X4) and `GET /api/v1/actions/{action_id}` (X5)
 * against real Postgres, with Keycloak JWKS and OPA (capabilities and the org
 * tree) faked over HTTP. Needs SERVED_DOMAINS to serve blue_dot seeker and
 * provider and API_DOMAIN to name the listening port, e.g.
 *   SERVED_DOMAINS=blue_dot/seeker,blue_dot/provider API_DOMAIN=http://localhost:2742
 *   pnpm --filter api test:integration src/routes/v1/action/__tests__/actions_read.integration.test.ts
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
const SERVICE_CLIENT = `axr-svc-${run}`;
const PORTAL_CLIENT = `axr-portal-${run}`;
const KID = 'actions-read-test-key';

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
const { consent_record, pii_reveal_audit, profile_contact, users } = await import('@api/db/postgres/schema');
const { encryptPiiBlob, getPiiKey } = await import('@dpg/auth');
const database = await import('@dpg/database');
const { items, item_actions } = database;
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount } = await import('@/services/accounts/account_store');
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


interface ItemOpts {
  custodian?: string;
  birthYear?: number;
  lifecycle?: 'live' | 'paused' | 'retired';
  state?: Record<string, unknown>;
  secret?: Record<string, unknown>;
  locations?: Array<{ lat: number; lng: number }>;
}

const seedItem = async (kind: typeof SEEKER, owner: string, opts: ItemOpts = {}) => {
  const id = randomUUID();
  await db.insert(items).values({
    item_network: NETWORK,
    item_domain: kind.domain,
    item_type: kind.type,
    item_id: id,
    item_instance_url: instanceUrl,
    item_schema_url: `${instanceUrl}/api/v1/network/schema/${NETWORK}/${kind.domain}/${kind.type}`,
    item_state: opts.state ?? {},
    item_private_state: opts.secret ? encryptPiiBlob(JSON.stringify(opts.secret), getPiiKey()) : '',
    item_locations: opts.locations ?? [],
    created_by: owner,
    custodian_org_id: opts.custodian ?? null,
    custodian_coordinator_id: opts.custodian ? COORDINATOR : null,
    subject_birth_year: opts.birthYear ?? null,
    lifecycle_status: opts.lifecycle ?? 'live',
  });
  return id;
};

const STAMP = new Date('2026-12-01T10:00:00.123Z');

/** An `apply` action straight into the table, so sort keys can be set and tied. */
const seedAction = async (
  sourceId: string,
  sourceOwner: string,
  targetId: string,
  targetOwner: string,
  opts: { status?: string; updatedAt?: Date; matchScore?: number | null } = {},
) => {
  const id = randomUUID();
  await db.insert(item_actions).values({
    action_type: ACTION_TYPE,
    partition_network: NETWORK,
    action_id: id,
    action_status: opts.status ?? 'created',
    source_item_network: NETWORK,
    source_item_domain: SEEKER.domain,
    source_item_type: SEEKER.type,
    source_item_id: sourceId,
    source_item_instance_url: instanceUrl,
    source_item_owner: sourceOwner,
    target_item_network: NETWORK,
    target_item_domain: PROVIDER.domain,
    target_item_type: PROVIDER.type,
    target_item_id: targetId,
    target_item_instance_url: instanceUrl,
    target_item_owner: targetOwner,
    match_score: opts.matchScore ?? null,
    created_at: opts.updatedAt ?? new Date(),
    updated_at: opts.updatedAt ?? new Date(),
  });
  return id;
};

/** A seeker (with a private name) applying to a job posting held by `custodian`. */
const application = async (
  opts: { status?: string; custodian?: string; seeker?: ItemOpts; posting?: ItemOpts } = {},
) => {
  const seeker = await participant();
  const employer = await participant();
  const sourceId = await seedItem(SEEKER, seeker, {
    state: { name: 'S***' },
    secret: { name: 'Sita Devi' },
    ...opts.seeker,
  });
  const targetId = await seedItem(PROVIDER, employer, {
    custodian: opts.custodian,
    state: { jobProviderName: 'Acme Works', hiringManagerName: 'R***' },
    secret: { hiringManagerName: 'Ravi Kumar' },
    ...opts.posting,
  });
  const actionId = await seedAction(sourceId, seeker, targetId, employer, { status: opts.status });
  return { seeker, employer, sourceId, targetId, actionId };
};

/** A participant named on the job posting (#1208), on their sign-in contact. */
const namedOnPosting = async (targetId: string) => {
  const person = await participant();
  const [user] = await db.select({ contactId: users.contactId }).from(users).where(eq(users.id, person));
  if (!user?.contactId) throw new Error('seeded participant has no contact');
  await db.insert(profile_contact).values({
    itemId: targetId,
    itemNetwork: NETWORK,
    itemDomain: PROVIDER.domain,
    itemType: PROVIDER.type,
    contactId: user.contactId,
    role: 'hiring_manager',
    createdBy: 'service:integration-test',
  });
  return person;
};

const get = (headers: Caller, url: string, extra: Caller = {}) =>
  app.inject({ method: 'GET', url, headers: { ...headers, ...extra } });

const auditRows = (actionId: string) =>
  db.select().from(pii_reveal_audit).where(eq(pii_reveal_audit.actionId, actionId));

let serviceAccountId = '';
let serviceOrgId = '';

describeIf('GET /actions, GET /actions/{action_id} (integration, #1102)', () => {
  beforeAll(async () => {
    instanceUrl = getCurrentApiBaseUrl();
    serviceAccountId = randomUUID();
    await seedAccount(serviceAccountId, { accountType: 'service' });
    accountIds.push(serviceAccountId);
    serviceOrgId = await seedOrg(SERVICE_CLIENT, 'network_service');
    await db.insert(member).values({
      id: `mem_${randomUUID()}`,
      organizationId: serviceOrgId,
      userId: serviceAccountId,
      role: 'service',
      createdAt: new Date(),
    });
    aggA = await seedOrg(`axr-a-${run}`, 'aggregator');
    aggB = await seedOrg(`axr-b-${run}`, 'aggregator');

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
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (accountIds.length > 0) {
      await db.delete(pii_reveal_audit).where(inArray(pii_reveal_audit.viewerUserId, accountIds));
      await db.delete(item_actions).where(inArray(item_actions.source_item_owner, accountIds));
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
      await db.delete(items).where(inArray(items.created_by, accountIds));
    }
    if (orgIds.length > 0) await db.delete(member).where(inArray(member.organizationId, orgIds));
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
  });

  // The old voice call (#1266): a bot lists one named person's requests.
  describe('GET /action/fetch', () => {
    const asBot = async (org = serviceOrgId): Promise<Caller> => ({
      authorization: `Bearer ${await mint({ azp: SERVICE_CLIENT }, ['signals-api'])}`,
      'x-acting-org-id': org,
    });
    const fetchFor = async (person: string, query = '') =>
      get(await asBot(), `/api/v1/action/fetch?acting_as_user_id=${person}${query}`);

    it("a bot lists the named person's requests and none of another person's", async () => {
      const a = await application({ status: 'accepted' });
      const b = await application();
      await db
        .update(item_actions)
        .set({ performed_by_coordinator_id: COORDINATOR })
        .where(eq(item_actions.action_id, a.actionId));

      const res = await fetchFor(a.employer, '&include=counts');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers).toHaveProperty('deprecation');
      const json = res.json();
      expect(json.actions).toHaveLength(1);
      // Accepted and live, so the other side's name shows.
      expect(json.actions[0]).toMatchObject({
        action_id: a.actionId,
        ownership_roles: ['received'],
        source_item_name: 'Sita Devi',
        target_item_name: 'Acme Works',
      });
      expect(json.meta).toMatchObject({ total: 1, counts: { all: 1 } });
      expect(res.body).not.toContain(b.actionId);
      // Only the name: the employer's own private fields are never in the answer.
      expect(res.body).not.toContain('Ravi Kumar');
      expect(json.actions[0]).not.toHaveProperty('performed_by_coordinator_id');
      expect(res.body).not.toContain(COORDINATOR);

      const others = await fetchFor(a.employer, `&item_id=${b.targetId}`);
      expect(others.statusCode, others.body).toBe(403);
      expect(others.json()).toMatchObject({ error: 'FORBIDDEN_ITEM' });
    });

    it("masks the other side's name before acceptance and when that profile is paused", async () => {
      const open = await application();
      const paused = await application({
        status: 'accepted',
        seeker: { state: { name: 'S***' }, secret: { name: 'Sita Devi' }, lifecycle: 'paused' },
      });
      for (const { employer } of [open, paused]) {
        const res = await fetchFor(employer);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().actions).toMatchObject([{ source_item_name: 'S***' }]);
        expect(res.body).not.toContain('Sita Devi');
      }
    });

    /** An accepted request from a minor, whose live profile has a private name. */
    const fromMinor = async (how: 'own account' | 'held by a guardian') => {
      const owner = await participant(how === 'own account' ? 15 : 40);
      const employer = await participant();
      const source = await seedItem(SEEKER, owner, {
        state: { name: 'S***' },
        secret: { name: 'Sita Devi' },
        birthYear: how === 'own account' ? undefined : new Date().getUTCFullYear() - 12,
      });
      const posting = await seedItem(PROVIDER, employer, { state: { jobProviderName: 'Acme Works' } });
      return { employer, actionId: await seedAction(source, owner, posting, employer, { status: 'accepted' }) };
    };

    it.each(['own account', 'held by a guardian'] as const)(
      "masks a minor's name after acceptance (%s); the person still sees it in the app",
      async (how) => {
        const { employer, actionId } = await fromMinor(how);

        const res = await fetchFor(employer);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().actions).toMatchObject([
          { action_id: actionId, source_item_name: 'S***', target_item_name: 'Acme Works' },
        ]);
        expect(res.body).not.toContain('Sita Devi');
        expect((await fetchFor(employer, '&q=sita')).json().actions).toEqual([]);

        const session = await ownerSession(employer);
        expect((await get(session, '/api/v1/actions')).json().data).toMatchObject([{ source_item_name: 'Sita Devi' }]);
        expect((await get(session, `/api/v1/actions/${actionId}`)).json()).toMatchObject({ source_item_name: 'Sita Devi' });
      },
    );

    it('shows the name when the age is not on file', async () => {
      const a = await application({ status: 'accepted' });
      await db.update(users).set({ age: null }).where(eq(users.id, a.seeker));
      expect((await fetchFor(a.employer)).json().actions).toMatchObject([{ source_item_name: 'Sita Devi' }]);
    });

    it.each([
      { why: 'an adult birth year but a minor account age', age: 15, birthYear: 1990, shown: 'S***' },
      { why: "an adult's profile held by an adult guardian", age: 45, birthYear: 1990, shown: 'Sita Devi' },
    ])('$why: the name reads $shown', async ({ age, birthYear, shown }) => {
      const a = await application({
        status: 'accepted',
        seeker: { state: { name: 'S***' }, secret: { name: 'Sita Devi' }, birthYear },
      });
      await db.update(users).set({ age }).where(eq(users.id, a.seeker));
      expect((await fetchFor(a.employer)).json().actions).toMatchObject([{ source_item_name: shown }]);
    });

    it('accepts the person id in upper case', async () => {
      const a = await application();
      const res = await fetchFor(a.employer.toUpperCase(), `&item_id=${a.targetId}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().actions).toMatchObject([{ action_id: a.actionId, ownership_roles: ['received'] }]);
    });

    it('refuses a signed-in person', async () => {
      const mine = await application();
      const res = await get(await ownerSession(mine.seeker), `/api/v1/action/fetch?acting_as_user_id=${mine.seeker}`);
      expect(res.statusCode, res.body).toBe(403);
      expect(res.body).not.toContain(mine.actionId);
    });

    it("leaves a child's requests out of the guardian's list, total and counts", async () => {
      const guardian = await participant(40);
      const own = await seedItem(SEEKER, guardian);
      const childs = await seedItem(SEEKER, guardian, { birthYear: new Date().getUTCFullYear() - 12 });
      const employer = await participant();
      const posting = await seedItem(PROVIDER, employer);
      const ownAction = await seedAction(own, guardian, posting, employer);
      await seedAction(childs, guardian, posting, employer);

      const res = await fetchFor(guardian, '&include=counts');
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.actions.map((x: { action_id: string }) => x.action_id)).toEqual([ownAction]);
      expect(json.meta).toMatchObject({ total: 1, counts: { all: 1 } });
      expect(res.body).not.toContain(childs);

      const named = await fetchFor(guardian, `&item_id=${childs}`);
      expect(named.statusCode, named.body).toBe(403);
      expect(named.json()).toMatchObject({ error: 'FORBIDDEN_ITEM' });
    });
  });

  describe('GET /actions (X4)', () => {
    it('an owner lists their own actions, sent and received, and no one else\'s', async () => {
      const mine = await application();
      const other = await application();
      const res = await get(await ownerSession(mine.seeker), '/api/v1/actions?include=total');
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.data.map((a: { action_id: string }) => a.action_id)).toEqual([mine.actionId]);
      expect(json.data[0]).toMatchObject({ ownership_roles: ['initiated'], target_item_name: 'Acme Works' });
      expect(json.total).toBe(1);
      expect(json.next_cursor).toBeUndefined();
      expect(json.data.some((a: { action_id: string }) => a.action_id === other.actionId)).toBe(false);

      const received = await get(await ownerSession(mine.employer), '/api/v1/actions');
      expect(received.json().data).toMatchObject([{ action_id: mine.actionId, ownership_roles: ['received'] }]);
    });

    it('a person named on the job posting lists and opens its applications; a stranger sees none', async () => {
      const posted = await application({ status: 'accepted' });
      const other = await application();
      const hm = await namedOnPosting(posted.targetId);
      const res = await get(await ownerSession(hm), '/api/v1/actions');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data).toMatchObject([
        { action_id: posted.actionId, ownership_roles: ['received'], source_item_name: 'Sita Devi' },
      ]);
      expect(res.json().data.some((a: { action_id: string }) => a.action_id === other.actionId)).toBe(false);
      const one = await get(await ownerSession(hm), `/api/v1/actions/${posted.actionId}`);
      expect(one.statusCode, one.body).toBe(200);

      const stranger = await participant();
      expect((await get(await ownerSession(stranger), '/api/v1/actions')).json().data).toEqual([]);
      expect((await get(await ownerSession(stranger), `/api/v1/actions/${posted.actionId}`)).statusCode).toBe(404);
    });

    it('an owner sees the counterparty private name only at a revealing status', async () => {
      const open = await application();
      const accepted = await application({ status: 'accepted' });
      const a = await get(await ownerSession(open.employer), '/api/v1/actions');
      expect(a.json().data[0]).toMatchObject({ source_item_name: 'S***' });
      const b = await get(await ownerSession(accepted.employer), '/api/v1/actions');
      expect(b.json().data[0]).toMatchObject({ source_item_name: 'Sita Devi' });
    });

    it('an org lists the actions on profiles in its custody; another org gets none', async () => {
      const org = await seedOrg(`axr-c-${run}`, 'aggregator');
      const held = await application({ custodian: org });
      const res = await get(await asCoordinator(org), '/api/v1/actions?include=counts');
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.data.map((a: { action_id: string }) => a.action_id)).toEqual([held.actionId]);
      // Orgs see names masked: a list never carries private data.
      expect(json.data[0]).toMatchObject({ ownership_roles: ['received'], source_item_name: 'S***' });
      expect(json.counts).toMatchObject({ all: 1, needs_response: 1, sent: 0 });

      const otherOrg = await seedOrg(`axr-d-${run}`, 'aggregator');
      const none = await get(await asCoordinator(otherOrg), `/api/v1/actions?item_ids=${held.targetId}`);
      expect(none.statusCode, none.body).toBe(404);
      expect(none.json()).toMatchObject({ code: 'item_not_found' });
      const empty = await get(await asCoordinator(otherOrg), '/api/v1/actions');
      expect(empty.statusCode, empty.body).toBe(200);
      expect(empty.json().data).toEqual([]);
    });

    it('a coordinator without profiles.view is refused', async () => {
      deniedCapabilities.add('profiles.view');
      const res = await get(await asCoordinator(aggA), '/api/v1/actions');
      expect(res.statusCode, res.body).toBe(403);
    });

    it('a coordinator sees no action on a colleague\'s profile; the org owner sees it', async () => {
      const org = await seedOrg(`axr-g-${run}`, 'aggregator');
      const held = await application({ custodian: org });
      const colleague = await asCoordinator(org, randomUUID());
      expect((await get(colleague, '/api/v1/actions')).json().data).toEqual([]);
      expect((await get(colleague, `/api/v1/actions/${held.actionId}`)).statusCode).toBe(404);
      const owner = await get(await asOrgOwner(org), '/api/v1/actions');
      expect(owner.json().data.map((a: { action_id: string }) => a.action_id)).toEqual([held.actionId]);
    });

    it('an org list is 503 when the org tree cannot answer', async () => {
      const org = await seedOrg(`axr-e-${run}`, 'aggregator');
      await application({ custodian: aggB });
      treeDown = true;
      const res = await get(await asOrgOwner(org), '/api/v1/actions');
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json()).toMatchObject({ code: 'permissions_unavailable' });
    });

    it('an org never lists an action through a minor\'s profile it holds', async () => {
      const org = await seedOrg(`axr-m-${run}`, 'aggregator');
      const guardian = await participant(40);
      const minorItem = await seedItem(SEEKER, guardian, { custodian: org, birthYear: new Date().getUTCFullYear() - 12 });
      const employer = await participant();
      const posting = await seedItem(PROVIDER, employer);
      const actionId = await seedAction(minorItem, guardian, posting, employer);
      const res = await get(await asCoordinator(org), '/api/v1/actions');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data).toEqual([]);
      const read = await get(await asCoordinator(org), `/api/v1/actions/${actionId}`);
      expect(read.statusCode, read.body).toBe(404);
      // The guardian still sees it in the app.
      const own = await get(await ownerSession(guardian), '/api/v1/actions');
      expect(own.json().data.map((a: { action_id: string }) => a.action_id)).toEqual([actionId]);
    });

    describe('cursor paging', () => {
      // Five actions from one seeker with tied sort keys: every row has the
      // same updated_at, two share a match score, two share a distance.
      let owner = '';
      const ids: string[] = [];
      const scores: Record<string, number | null> = {};
      const distanceRank: Record<string, number> = {};

      beforeAll(async () => {
        owner = await participant();
        const seeker = await seedItem(SEEKER, owner, { locations: [{ lat: 12.97, lng: 77.59 }] });
        const plan: Array<{ score: number | null; at: { lat: number; lng: number } | null; rank: number }> = [
          { score: 5, at: { lat: 12.98, lng: 77.6 }, rank: 0 },
          { score: 5, at: { lat: 12.98, lng: 77.6 }, rank: 0 },
          { score: 7, at: { lat: 13.1, lng: 77.7 }, rank: 1 },
          { score: null, at: null, rank: 2 },
          { score: null, at: null, rank: 2 },
        ];
        for (const p of plan) {
          const employer = await participant();
          const posting = await seedItem(PROVIDER, employer, { locations: p.at ? [p.at] : [] });
          const id = await seedAction(seeker, owner, posting, employer, { updatedAt: STAMP, matchScore: p.score });
          ids.push(id);
          scores[id] = p.score;
          distanceRank[id] = p.rank;
        }
      });

      const byIdDesc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
      const expected: Record<string, () => string[]> = {
        recent: () => [...ids].sort(byIdDesc),
        oldest: () => [...ids].sort((a, b) => -byIdDesc(a, b)),
        match_score: () =>
          [...ids].sort((a, b) => {
            const sa = scores[a] ?? -Infinity;
            const sb = scores[b] ?? -Infinity;
            return sb - sa || byIdDesc(a, b);
          }),
        distance: () => [...ids].sort((a, b) => (distanceRank[a] ?? 0) - (distanceRank[b] ?? 0) || byIdDesc(a, b)),
      };

      for (const sort of ['recent', 'oldest', 'match_score', 'distance'] as const) {
        it(`pages by ${sort} without gaps or repeats across tied keys`, async () => {
          const headers = await ownerSession(owner);
          const seen: string[] = [];
          let cursor: string | undefined;
          for (let page = 0; page < 5; page++) {
            const url = `/api/v1/actions?sort=${sort}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
            const res = await get(headers, url);
            expect(res.statusCode, res.body).toBe(200);
            const json = res.json();
            seen.push(...json.data.map((a: { action_id: string }) => a.action_id));
            cursor = json.next_cursor;
            if (!cursor) break;
          }
          expect(cursor).toBeUndefined();
          expect(seen).toEqual(expected[sort]());
        });
      }

      it('a cursor that this list did not issue is 400 INVALID_CURSOR', async () => {
        const headers = await ownerSession(owner);
        const first = await get(headers, '/api/v1/actions?sort=recent&limit=2');
        const issued: string = first.json().next_cursor;
        const decoded = JSON.parse(Buffer.from(issued, 'base64url').toString('utf8'));
        const forge = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
        const bad = [
          'not-a-cursor',
          forge({ ...decoded, s: 'oldest' }),
          forge({ ...decoded, t: '2026-02-30T10:00:00.000000' }),
          forge({ ...decoded, i: 'abc' }),
          forge({ ...decoded, extra: 1 }),
        ];
        for (const c of bad) {
          const res = await get(headers, `/api/v1/actions?sort=recent&limit=2&cursor=${encodeURIComponent(c)}`);
          expect(res.statusCode, `${c}: ${res.body}`).toBe(400);
          expect(res.json()).toMatchObject({ code: 'invalid_cursor' });
        }
        const wrongSort = await get(headers, `/api/v1/actions?sort=oldest&limit=2&cursor=${encodeURIComponent(issued)}`);
        expect(wrongSort.statusCode).toBe(400);
      });
    });
  });

  describe('GET /actions/{action_id} (X5)', () => {
    it('a participant reads the action; anyone else gets 404', async () => {
      const app1 = await application();
      const res = await get(await ownerSession(app1.seeker), `/api/v1/actions/${app1.actionId}?include=counterparty`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({
        action_id: app1.actionId,
        ownership_roles: ['initiated'],
        counterparty: { domain: PROVIDER.domain, item_type: PROVIDER.type },
      });
      expect(res.headers.etag).toBeDefined();
      const again = await get(await ownerSession(app1.seeker), `/api/v1/actions/${app1.actionId}?include=counterparty`, {
        'if-none-match': String(res.headers.etag),
      });
      expect(again.statusCode).toBe(304);

      const stranger = await get(await ownerSession(await participant()), `/api/v1/actions/${app1.actionId}`);
      expect(stranger.statusCode, stranger.body).toBe(404);
      expect(stranger.json()).toMatchObject({ code: 'action_not_found' });
      const missing = await get(await ownerSession(app1.seeker), `/api/v1/actions/${randomUUID()}`);
      expect(missing.statusCode).toBe(404);
    });

    const seedEvent = (app1: { actionId: string; sourceId: string; targetId: string; seeker: string; employer: string }) =>
      db.insert(database.action_events).values({
        action_type: ACTION_TYPE,
        partition_network: NETWORK,
        origin_instance_domain: instanceUrl,
        action_id: app1.actionId,
        action_status: 'created',
        update_count: 0,
        source_item_network: NETWORK,
        source_item_domain: SEEKER.domain,
        source_item_type: SEEKER.type,
        source_item_id: app1.sourceId,
        source_item_instance_url: instanceUrl,
        source_item_owner: app1.seeker,
        source_item_locations: [{ lat: 12.97, lng: 77.59 }],
        target_item_network: NETWORK,
        target_item_domain: PROVIDER.domain,
        target_item_type: PROVIDER.type,
        target_item_id: app1.targetId,
        target_item_instance_url: instanceUrl,
        target_item_owner: app1.employer,
        target_item_locations: [{ lat: 12.98, lng: 77.6 }],
        event_payload: {},
      });

    it('include=events returns the action\'s events, with locations, to an owner', async () => {
      const app1 = await application();
      await seedEvent(app1);
      const res = await get(await ownerSession(app1.employer), `/api/v1/actions/${app1.actionId}?include=events`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().events).toMatchObject([
        {
          action_id: app1.actionId,
          action_status: 'created',
          update_count: 0,
          source_item_locations: [{ lat: 12.97, lng: 77.59 }],
          target_item_locations: [{ lat: 12.98, lng: 77.6 }],
        },
      ]);
    });

    it('an org holding the posting lists and reads a minor\'s application; its events carry no locations', async () => {
      const org = await seedOrg(`axr-h-${run}`, 'aggregator');
      const minorApp = await application({ custodian: org, seeker: { birthYear: new Date().getUTCFullYear() - 12 } });
      await seedEvent(minorApp);
      const coordinator = await asCoordinator(org);
      const list = await get(coordinator, '/api/v1/actions');
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().data).toMatchObject([{ action_id: minorApp.actionId, ownership_roles: ['received'], source_item_name: 'S***' }]);
      const res = await get(coordinator, `/api/v1/actions/${minorApp.actionId}?include=events`);
      expect(res.statusCode, res.body).toBe(200);
      const events = res.json().events;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action_id: minorApp.actionId, action_status: 'created' });
      expect(events[0]).not.toHaveProperty('source_item_locations');
      expect(events[0]).not.toHaveProperty('target_item_locations');
    });

    it('an org reads an action on a profile in its custody; outside reach is 404; tree down is 503', async () => {
      const held = await application({ custodian: aggA });
      const res = await get(await asCoordinator(aggA), `/api/v1/actions/${held.actionId}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ action_id: held.actionId, ownership_roles: ['received'] });
      const other = await get(await asCoordinator(aggB), `/api/v1/actions/${held.actionId}`);
      expect(other.statusCode, other.body).toBe(404);
      treeDown = true;
      const down = await get(await asOrgOwner(aggB), `/api/v1/actions/${held.actionId}`);
      expect(down.statusCode, down.body).toBe(503);
    });

    describe('reveal=contact', () => {
      it('is refused before a revealing status, with no audit', async () => {
        const app1 = await application({ status: 'created' });
        const res = await get(await ownerSession(app1.employer), `/api/v1/actions/${app1.actionId}?reveal=contact`);
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json()).toMatchObject({ code: 'contact_not_revealable' });
        expect(await auditRows(app1.actionId)).toHaveLength(0);
      });

      it('an owner at a revealing status gets the counterparty contact, one audit row, no-store', async () => {
        const app1 = await application({ status: 'accepted' });
        const res = await get(await ownerSession(app1.employer), `/api/v1/actions/${app1.actionId}?reveal=contact`);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.headers.etag).toBeUndefined();
        expect(res.json().contact).toMatchObject({
          revealed: true,
          item: { item_id: app1.sourceId, item_state: { name: 'Sita Devi' } },
        });
        const audit = await auditRows(app1.actionId);
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({
          viewerUserId: app1.employer,
          revealedItemId: app1.sourceId,
          revealedItemOwner: app1.seeker,
          revealedActionStatusAtView: 'accepted',
        });
      });

      it('is not revealed while the viewer\'s own profile is not live, or after the counterparty retired', async () => {
        const paused = await application({ status: 'accepted', posting: { lifecycle: 'paused' } });
        const a = await get(await ownerSession(paused.employer), `/api/v1/actions/${paused.actionId}?reveal=contact`);
        expect(a.statusCode, a.body).toBe(200);
        expect(a.json().contact).toMatchObject({ revealed: false, reveal_blocked_reason: 'self', item: { item_state: { name: 'S***' } } });
        const retired = await application({ status: 'accepted', seeker: { lifecycle: 'retired' } });
        const b = await get(await ownerSession(retired.employer), `/api/v1/actions/${retired.actionId}?reveal=contact`);
        expect(b.json().contact).toMatchObject({ revealed: false, reveal_blocked_reason: 'retired' });
        expect(await auditRows(paused.actionId)).toHaveLength(0);
        expect(await auditRows(retired.actionId)).toHaveLength(0);
      });

      it('an org needs profiles.view_pii; with it the reveal is audited against the caller', async () => {
        const org = await seedOrg(`axr-p-${run}`, 'aggregator');
        const app1 = await application({ status: 'accepted', custodian: org });
        deniedCapabilities.add('profiles.view_pii');
        const refused = await get(await asCoordinator(org), `/api/v1/actions/${app1.actionId}?reveal=contact`);
        expect(refused.statusCode, refused.body).toBe(403);
        expect(refused.json()).toMatchObject({ code: 'pii_not_allowed' });
        expect(await auditRows(app1.actionId)).toHaveLength(0);

        deniedCapabilities.clear();
        const res = await get(await asCoordinator(org), `/api/v1/actions/${app1.actionId}?reveal=contact`);
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().contact).toMatchObject({ revealed: true, item: { item_state: { name: 'Sita Devi' } } });
        const audit = await auditRows(app1.actionId);
        expect(audit).toHaveLength(1);
        expect(audit[0]).toMatchObject({ viewerUserId: serviceAccountId, revealedItemId: app1.sourceId });
      });

      it('a reveal whose audit cannot be written is 500 and reveals nothing', async () => {
        const app1 = await application({ status: 'accepted' });
        vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('audit store down'));
        const res = await get(await ownerSession(app1.employer), `/api/v1/actions/${app1.actionId}?reveal=contact`);
        expect(res.statusCode, res.body).toBe(500);
        expect(res.json()).toMatchObject({ code: 'reveal_audit_failed' });
        expect(res.body).not.toContain('Sita Devi');
        expect(await auditRows(app1.actionId)).toHaveLength(0);
      });

      it('a minor\'s contact is revealed to the owner as today, never to an org', async () => {
        const org = await seedOrg(`axr-q-${run}`, 'aggregator');
        const minorApp = await application({
          status: 'accepted',
          custodian: org,
          seeker: { birthYear: new Date().getUTCFullYear() - 12 },
        });
        const owner = await get(await ownerSession(minorApp.employer), `/api/v1/actions/${minorApp.actionId}?reveal=contact`);
        expect(owner.statusCode, owner.body).toBe(200);
        expect(owner.json().contact).toMatchObject({ revealed: true });
        const byOrg = await get(await asCoordinator(org), `/api/v1/actions/${minorApp.actionId}?reveal=contact`);
        expect(byOrg.statusCode, byOrg.body).toBe(403);
        expect(byOrg.json()).toMatchObject({ code: 'contact_not_revealable' });
        expect(byOrg.body).not.toContain('Sita Devi');
        expect(await auditRows(minorApp.actionId)).toHaveLength(1);
      });
    });
  });

  // signals-dpg#1105: the old reads are gone; GET /actions replaces them.
  describe('old routes', () => {
    it('GET /action/{id}/contact-details answers 404', async () => {
      const app1 = await application({ status: 'accepted' });
      const headers = await ownerSession(app1.employer);
      expect((await get(headers, `/api/v1/action/${app1.actionId}/contact-details`)).statusCode).toBe(404);
    });
  });
});

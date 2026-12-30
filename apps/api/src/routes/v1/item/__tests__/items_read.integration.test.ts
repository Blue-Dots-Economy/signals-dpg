/**
 * #1099 — `GET /api/v1/items/{item_id}` (I2) and `GET /api/v1/items` (I3)
 * against real Postgres and Redis, a loopback JWKS, a fake OPA and a real
 * `sid` browser session, with `registerRouteAccess` applied as in the app.
 * Items are created through `POST /items`, so private fields are stored
 * masked and encrypted as in production.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/routes/v1/item/__tests__/items_read.integration.test.ts
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));
vi.mock('@/utils/notificationClient', () => ({ getNotificationClient: () => undefined }));
vi.mock('@/notifications/notify_item_lifecycle', () => ({ dispatchItemLifecycleNotification: async () => {} }));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const SERVICE_CLIENT = `itr-svc-${run}`;
const PORTAL_CLIENT = `itr-portal-${run}`;
const NARROWED_CLIENT = `itr-qr-${run}`;
const KID = 'items-read-test-key';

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

// Capabilities the fake OPA refuses to the coordinator; every other one is allowed.
const deniedCapabilities = new Set<string>();
const orgTree = new Map<string, { parent: string | null; type: string; ancestors: string[] }>();
// When set, every org-tree read fails as an OPA outage would.
let treeDown = false;
// When set, OPA answers but has no org tree loaded: every node read is empty.
let treeEmpty = false;
const opaServer: Server = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/v1/data/org_tree/') && treeDown) {
    res.writeHead(500);
    res.end();
    return;
  }
  if (req.method === 'GET' && req.url?.startsWith('/v1/data/org_tree/')) {
    const node = treeEmpty ? undefined : orgTree.get(decodeURIComponent(req.url.slice('/v1/data/org_tree/'.length)));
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

// src/config.ts reads these at import, so they are set before the dynamic imports.
process.env.KEYCLOAK_BASE_URL = baseUrl;
process.env.KEYCLOAK_INTERNAL_BASE_URL = baseUrl;
process.env.KEYCLOAK_SERVICE_CLIENT_IDS = `${SERVICE_CLIENT},${NARROWED_CLIENT}`;
process.env.SERVICE_NARROWED_CLIENT_IDS = NARROWED_CLIENT;
process.env.KEYCLOAK_FORWARDED_CLIENTS = `${PORTAL_CLIENT}:${SERVICE_CLIENT}`;
process.env.ACTING_ORG_SOURCE = 'header';
process.env.OPA_URL = `http://127.0.0.1:${opaAddress.port}`;

const { db } = await import('@api/db/postgres/drizzle_config');
const { member, organization } = await import('@api/db/postgres/schema/auth');
const { consent_record, pii_reveal_audit } = await import('@api/db/postgres/schema');
const { items } = await import('@dpg/database');
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount } = await import('@/services/accounts/account_store');
const { createSession } = await import('@/services/auth/browser_session');
const { keycloakConfig } = await import('@/config');
const { generateMinimalItemState, resolveBindings } = await import('../../__tests__/integration_helpers');
const { default: accounts_routes } = await import('../../accounts/accounts_routes');
const { default: items_routes } = await import('../items_routes');
const { registerRouteAccess } = await import('@/plugins/route_access');
const { getNetworkConfigById } = await import('@/network_configs');

const orgIds: string[] = [];
const accountIds: string[] = [];
let app: FastifyInstance;
let serviceAccountId = '';
let aggA = '';
let aggB = '';
let network = '';
let domain = '';
let itemType = '';
let itemState: Record<string, unknown> = {};
let privateFields: string[] = [];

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

const asNarrowed = async (org: string): Promise<Caller> => ({
  authorization: `Bearer ${await mint({ azp: NARROWED_CLIENT }, ['account'])}`,
  'x-acting-org-id': org,
  'x-acting-coordinator-id': COORDINATOR,
});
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

const getItem = (headers: Caller, itemId: string, query = '') =>
  app.inject({ method: 'GET', url: `/api/v1/items/${itemId}${query}`, headers });
const listItems = (headers: Caller, query = '') =>
  app.inject({ method: 'GET', url: `/api/v1/items${query}`, headers });

const consent = { category: 'profile_creation', version: 1 };

const seededParticipant = async () => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'participant', account: { age: 30 } });
  accountIds.push(id);
  return id;
};

/** An account made through A1 by `caller` (so it holds the onboarding org). */
const accountVia = async (caller: Caller) => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/users',
    headers: caller,
    payload: {
      phone_number: `+9198${String(randomInt(10_000_000, 99_999_999))}`,
      name: 'Asha',
      channel: 'link',
      network,
      domain,
      age: 30,
      consents: [
        { type: 'platform_terms', version: 1 },
        { type: 'privacy', version: 1 },
      ],
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  const id: string = res.json().account_id;
  accountIds.push(id);
  return id;
};

const createAsOwner = async (ownerId: string) => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/items',
    headers: await ownerSession(ownerId),
    payload: { item_network: network, item_domain: domain, item_type: itemType, item_state: itemState, consent },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().item_id as string;
};

const createAsOrg = async (org: string, accountId: string) => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/items',
    headers: await asCoordinator(org),
    payload: { account_id: accountId, item_network: network, item_domain: domain, item_type: itemType, item_state: itemState },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().item_id as string;
};

const auditRows = (itemId: string) =>
  db.select().from(pii_reveal_audit).where(eq(pii_reveal_audit.revealedItemId, itemId));

describeIf('GET /items, GET /items/{item_id} (integration, #1099)', () => {
  beforeAll(async () => {
    const bindings = await resolveBindings();
    network = bindings.primary.network;
    domain = bindings.primary.domain;
    itemType = bindings.primary.item_type;
    itemState = generateMinimalItemState(bindings.primary.schema);
    const properties = (bindings.primary.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    privateFields = Object.keys(itemState).filter((k) => properties[k]?.private === true);
    // Every reveal assertion needs a private field to compare.
    if (privateFields.length === 0) {
      const cfg = await getNetworkConfigById(network);
      throw new Error(`no private field in the minimal state of ${cfg.id}/${domain}/${itemType}`);
    }

    serviceAccountId = randomUUID();
    await seedAccount(serviceAccountId, { accountType: 'service' });
    accountIds.push(serviceAccountId);
    const serviceOrg = await seedOrg(SERVICE_CLIENT, 'network_service');
    await db.insert(member).values({
      id: `mem_${randomUUID()}`,
      organizationId: serviceOrg,
      userId: serviceAccountId,
      role: 'service',
      createdAt: new Date(),
    });
    aggA = await seedOrg(`itr-a-${run}`, 'aggregator');
    aggB = await seedOrg(`itr-b-${run}`, 'aggregator');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(accounts_routes, { prefix: '/api/v1/users' });
    await app.register(items_routes, { prefix: '/api/v1/items' });
    await app.ready();
  });

  beforeEach(() => {
    deniedCapabilities.clear();
    treeDown = false;
    treeEmpty = false;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (accountIds.length > 0) {
      await db.delete(pii_reveal_audit).where(inArray(pii_reveal_audit.revealedItemOwner, accountIds));
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
      await db.delete(items).where(inArray(items.created_by, accountIds));
    }
    if (orgIds.length > 0) await db.delete(member).where(inArray(member.organizationId, orgIds));
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
  });

  describe('GET /items/{item_id} (I2)', () => {
    it('owner reads their own item masked, with ETag and no reveal audit', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await getItem(await ownerSession(ownerId), itemId);
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json).toMatchObject({ item_id: itemId, created_by: ownerId, item_network: network });
      expect(json).not.toHaveProperty('item_private_state');
      expect(json).not.toHaveProperty('custodian_org_id');
      for (const f of privateFields) expect(json.item_state[f]).not.toEqual(itemState[f]);
      const [row] = await db.select().from(items).where(eq(items.item_id, itemId));
      expect(res.headers.etag).toEqual(expect.stringMatching(new RegExp(`^"${row?.version}-[0-9a-f]{8}"$`)));
      expect(res.headers['cache-control']).toBe('private, no-cache');
      expect(await auditRows(itemId)).toHaveLength(0);
    });

    it('answers 304 to a matching If-None-Match', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const headers = await ownerSession(ownerId);
      const first = await getItem(headers, itemId);
      const etag = String(first.headers.etag);
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/items/${itemId}`,
        headers: { ...headers, 'if-none-match': etag },
      });
      expect(res.statusCode).toBe(304);
      expect(res.body).toBe('');
      expect(res.headers.etag).toBe(etag);
    });

    it('the ETag names the representation: a plain ETag does not answer a reveal or a projection', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const headers = await ownerSession(ownerId);
      const plain = String((await getItem(headers, itemId)).headers.etag);
      const revealed = await app.inject({
        method: 'GET',
        url: `/api/v1/items/${itemId}?reveal=private_state`,
        headers: { ...headers, 'if-none-match': plain },
      });
      expect(revealed.statusCode, revealed.body).toBe(200);
      for (const f of privateFields) expect(revealed.json().item_state[f]).toEqual(itemState[f]);
      const projected = await getItem(headers, itemId, '?fields=item_state');
      expect(projected.headers.etag).toBeDefined();
      expect(projected.headers.etag).not.toBe(plain);
      // The same representation asked in another order has the same ETag.
      const a = await getItem(headers, itemId, '?fields=item_state,lifecycle_status');
      const b = await getItem(headers, itemId, '?fields=lifecycle_status,item_state');
      expect(a.headers.etag).toBe(b.headers.etag);
    });

    it('include=consent or verification sends no ETag and never answers 304', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const headers = await ownerSession(ownerId);
      const plain = String((await getItem(headers, itemId)).headers.etag);
      for (const include of ['consent', 'verification']) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/items/${itemId}?include=${include}`,
          headers: { ...headers, 'if-none-match': `${plain}, *` },
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.headers.etag).toBeUndefined();
      }
    });

    it('include=verification without reveal carries only the status fields', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await getItem(await ownerSession(ownerId), itemId, '?include=verification');
      expect(res.statusCode, res.body).toBe(200);
      expect(Object.keys(res.json().verification).sort()).toEqual(['status', 'verified_at', 'verified_by']);
    });

    it('a reveal whose audit cannot be written is 500 and reveals nothing', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('audit store down'));
      const res = await getItem(await ownerSession(ownerId), itemId, '?reveal=private_state');
      expect(res.statusCode, res.body).toBe(500);
      expect(res.json()).toMatchObject({ error: 'REVEAL_AUDIT_FAILED' });
      for (const f of privateFields) expect(res.body).not.toContain(JSON.stringify(itemState[f]));
      expect(await auditRows(itemId)).toHaveLength(0);
    });

    it('owner reveals their own private fields: no capability needed, one audit row, no-store', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await getItem(await ownerSession(ownerId), itemId, '?reveal=private_state');
      expect(res.statusCode, res.body).toBe(200);
      for (const f of privateFields) expect(res.json().item_state[f]).toEqual(itemState[f]);
      expect(res.headers['cache-control']).toBe('private, no-store');
      const audit = await auditRows(itemId);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ viewerUserId: ownerId, revealedItemOwner: ownerId, actionId: null });
    });

    it('owner reading another person’s item gets 404', async () => {
      const ownerId = await seededParticipant();
      const otherId = await seededParticipant();
      const itemId = await createAsOwner(otherId);
      const res = await getItem(await ownerSession(ownerId), itemId);
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json()).toMatchObject({ error: 'ITEM_NOT_FOUND', code: 'item_not_found' });
    });

    it('a non-uuid or unknown id is 404', async () => {
      const ownerId = await seededParticipant();
      const headers = await ownerSession(ownerId);
      expect((await getItem(headers, 'not-a-uuid')).statusCode).toBe(404);
      expect((await getItem(headers, randomUUID())).statusCode).toBe(404);
    });

    it('custodian org reads the item it holds', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const res = await getItem(await asCoordinator(aggA), itemId);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ item_id: itemId, created_by: accountId });
    });

    it('a coordinator reads only their own profiles; the org owner reads all of them', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const colleague = await asCoordinator(aggA, randomUUID());
      expect((await getItem(colleague, itemId)).statusCode).toBe(404);
      expect((await listItems(colleague, `?item_id=${itemId}`)).json().data).toEqual([]);
      expect((await getItem(await asOrgOwner(aggA), itemId)).statusCode).toBe(200);
    });

    it('a service that names no coordinator reaches no profile', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const service = {
        authorization: `Bearer ${await mint({ azp: SERVICE_CLIENT }, ['account'])}`,
        'x-acting-org-id': aggA,
      };
      expect((await getItem(service, itemId)).statusCode).toBe(404);
      const named = { ...service, 'x-acting-coordinator-id': COORDINATOR };
      expect((await getItem(named, itemId)).statusCode).toBe(200);
    });

    it('the coordinator header does not widen a forwarded login', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const colleague = { ...(await asCoordinator(aggA, randomUUID())), 'x-acting-coordinator-id': COORDINATOR };
      expect((await getItem(colleague, itemId)).statusCode).toBe(404);
    });

    it('an org outside reach gets 404, and 503 when the tree cannot answer', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      expect((await getItem(await asCoordinator(aggB), itemId)).statusCode).toBe(404);
      treeDown = true;
      const res = await getItem(await asOrgOwner(aggB), itemId);
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json()).toMatchObject({ error: 'PERMISSIONS_UNAVAILABLE' });
    });

    it('an org reveal without profiles.view_pii is 403 PII_NOT_ALLOWED and writes no audit', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      deniedCapabilities.add('profiles.view_pii');
      const res = await getItem(await asCoordinator(aggA), itemId, '?reveal=private_state');
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ error: 'PII_NOT_ALLOWED', code: 'pii_not_allowed' });
      expect(await auditRows(itemId)).toHaveLength(0);
    });

    it('an org reveal with profiles.view_pii returns private fields and contact, and one audit row', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const res = await getItem(await asCoordinator(aggA), itemId, '?reveal=private_state,contact');
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      for (const f of privateFields) expect(json.item_state[f]).toEqual(itemState[f]);
      expect(json.contact).toBeDefined();
      expect(json.contact.phone.value).toEqual(expect.stringMatching(/^\+\d+$/));
      expect(res.headers['cache-control']).toBe('private, no-store');
      const audit = await auditRows(itemId);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ viewerUserId: serviceAccountId, revealedItemOwner: accountId });
    });

    it('the QR token cannot read items', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const res = await getItem(await asNarrowed(aggA), itemId, '?reveal=private_state');
      expect(res.statusCode, res.body).toBe(403);
      expect(await auditRows(itemId)).toHaveLength(0);
    });

    it('a row that fails to decrypt is returned masked with reveal_failed, unaudited', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      await db.update(items).set({ item_private_state: 'not-a-valid-blob' }).where(eq(items.item_id, itemId));
      const res = await getItem(await ownerSession(ownerId), itemId, '?reveal=private_state');
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.reveal_failed).toBe(true);
      for (const f of privateFields) expect(json.item_state[f]).not.toEqual(itemState[f]);
      expect(await auditRows(itemId)).toHaveLength(0);
    });

    it('fields= keeps only the named fields, include=consent adds the consent state', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await getItem(await ownerSession(ownerId), itemId, '?fields=item_state,lifecycle_status&include=consent');
      expect(res.statusCode, res.body).toBe(200);
      expect(Object.keys(res.json()).sort()).toEqual(['consent', 'item_id', 'item_state', 'lifecycle_status']);
      expect(res.json().consent).toEqual({
        profile_creation: true,
        record: expect.objectContaining({ category: 'profile_creation', decision: 'given', item_id: itemId }),
      });
    });
  });

  describe('GET /items (I3)', () => {
    it('owner lists their own items, newest first, and pages by cursor', async () => {
      const ownerId = await seededParticipant();
      const other = await seededParticipant();
      const ids = [await createAsOwner(ownerId), await createAsOwner(ownerId), await createAsOwner(ownerId)];
      await createAsOwner(other);
      const headers = await ownerSession(ownerId);
      const first = await listItems(headers, '?limit=2');
      expect(first.statusCode, first.body).toBe(200);
      const page1 = first.json();
      expect(page1.data.map((i: { item_id: string }) => i.item_id)).toEqual([ids[2], ids[1]]);
      expect(typeof page1.next_cursor).toBe('string');
      const second = await listItems(headers, `?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}`);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().data.map((i: { item_id: string }) => i.item_id)).toEqual([ids[0]]);
      expect(second.json()).not.toHaveProperty('next_cursor');
      const total = await listItems(headers, '?include=total&sort=created_at');
      expect(total.json().total).toBe(3);
      expect(total.json().data.map((i: { item_id: string }) => i.item_id)).toEqual(ids);
    });

    it('an id list returns the visible ids only; absent and unseen ids are silently missing', async () => {
      const ownerId = await seededParticipant();
      const other = await seededParticipant();
      const mine = await createAsOwner(ownerId);
      const theirs = await createAsOwner(other);
      const res = await listItems(await ownerSession(ownerId), `?item_id=${mine},${theirs},${randomUUID()},junk`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.map((i: { item_id: string }) => i.item_id)).toEqual([mine]);
    });

    it('more than 100 ids is 400', async () => {
      const ownerId = await seededParticipant();
      const ids = Array.from({ length: 101 }, () => randomUUID()).join(',');
      const res = await listItems(await ownerSession(ownerId), `?item_id=${ids}`);
      expect(res.statusCode, res.body).toBe(400);
    });

    it('a malformed cursor is 400', async () => {
      const ownerId = await seededParticipant();
      const res = await listItems(await ownerSession(ownerId), '?cursor=garbage');
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ error: 'INVALID_CURSOR' });
    });

    it('a cursor with a loose timestamp or a non-uuid id is 400', async () => {
      const ownerId = await seededParticipant();
      const headers = await ownerSession(ownerId);
      const encode = (c: Record<string, unknown>) => Buffer.from(JSON.stringify(c)).toString('base64url');
      for (const c of [
        { t: '2026-12-22', i: randomUUID(), s: '-created_at' },
        { t: '2026-12-22T10:00:00+05:30', i: randomUUID(), s: '-created_at' },
        { t: 'Tue, 22 Dec 2026 10:00:00 GMT', i: randomUUID(), s: '-created_at' },
        { t: '2026-12-22T10:00:00.000000Z', i: 'not-a-uuid', s: '-created_at' },
        { t: '2020-13-45T99:00:00.000000Z', i: randomUUID(), s: '-created_at' },
        { t: '2026-02-30T10:00:00.000000Z', i: randomUUID(), s: '-created_at' },
      ]) {
        const res = await listItems(headers, `?cursor=${encode(c)}`);
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json()).toMatchObject({ error: 'INVALID_CURSOR' });
      }
    });

    it('reveal needs an item_id or account_id filter', async () => {
      const ownerId = await seededParticipant();
      const res = await listItems(await ownerSession(ownerId), '?reveal=private_state');
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ error: 'REVEAL_NEEDS_IDS', code: 'reveal_needs_ids' });
    });

    it('org lists by account_id only the items it reaches; reveal by ids audits each revealed item', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const heldA = await createAsOrg(aggA, accountId);
      const heldB = await createAsOrg(aggB, accountId);
      const res = await listItems(await asCoordinator(aggA), `?account_id=${accountId}`);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.map((i: { item_id: string }) => i.item_id)).toEqual([heldA]);

      const revealed = await listItems(
        await asCoordinator(aggA),
        `?item_id=${heldA},${heldB}&reveal=private_state`,
      );
      expect(revealed.statusCode, revealed.body).toBe(200);
      const data = revealed.json().data;
      expect(data.map((i: { item_id: string }) => i.item_id)).toEqual([heldA]);
      for (const f of privateFields) expect(data[0].item_state[f]).toEqual(itemState[f]);
      expect(revealed.headers['cache-control']).toBe('private, no-store');
      expect(await auditRows(heldA)).toHaveLength(1);
      expect(await auditRows(heldB)).toHaveLength(0);
    });

    it('an org list fails closed with 503 when the tree cannot answer', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      await createAsOrg(aggA, accountId);
      treeDown = true;
      const res = await listItems(await asOrgOwner(aggB), `?account_id=${accountId}`);
      expect(res.statusCode, res.body).toBe(503);
    });

    it('an org list is 503 when OPA has no org tree loaded at all', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      await createAsOrg(aggA, accountId);
      treeEmpty = true;
      const res = await listItems(await asOrgOwner(aggB), `?account_id=${accountId}`);
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json()).toMatchObject({ error: 'PERMISSIONS_UNAVAILABLE' });
    });

    it('an item held by an org missing from the tree is out of reach, not an outage', async () => {
      const gone = await seedOrg(`itr-gone-${run}`, 'aggregator');
      const accountId = await accountVia(await asCoordinator(gone));
      const heldByGone = await createAsOrg(gone, accountId);
      const heldB = await createAsOrg(aggB, accountId);
      orgTree.delete(gone);
      const caller = await asOrgOwner(aggB);
      const byAccount = await listItems(caller, `?account_id=${accountId}`);
      expect(byAccount.statusCode, byAccount.body).toBe(200);
      expect(byAccount.json().data.map((i: { item_id: string }) => i.item_id)).toEqual([heldB]);
      const unfiltered = await listItems(caller, `?item_network=${network}&item_domain=${domain}&limit=1`);
      expect(unfiltered.statusCode, unfiltered.body).toBe(200);
      // An id held by the missing org answers exactly as an unknown id does.
      const held = await listItems(caller, `?item_id=${heldByGone}`);
      const unknown = await listItems(caller, `?item_id=${randomUUID()}`);
      expect(held.statusCode).toBe(200);
      expect(held.body).toBe(unknown.body);
    });

    it('lifecycle_status filters the list; retired is left out by default', async () => {
      const ownerId = await seededParticipant();
      const live = await createAsOwner(ownerId);
      const retired = await createAsOwner(ownerId);
      await db.update(items).set({ lifecycle_status: 'retired' }).where(eq(items.item_id, retired));
      const headers = await ownerSession(ownerId);
      const byDefault = await listItems(headers);
      expect(byDefault.json().data.map((i: { item_id: string }) => i.item_id)).toEqual([live]);
      const onlyRetired = await listItems(headers, '?lifecycle_status=retired');
      expect(onlyRetired.json().data.map((i: { item_id: string }) => i.item_id)).toEqual([retired]);
    });
  });
});

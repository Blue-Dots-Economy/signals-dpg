/**
 * #1100 — `PATCH /api/v1/items/{item_id}` (I4), `DELETE /api/v1/items/{item_id}`
 * (I5) and `POST /api/v1/items/{item_id}/lifecycle` (I6) against real Postgres
 * and Redis, a loopback JWKS, a fake OPA and a real `sid` browser session, with
 * `registerRouteAccess` applied as in the app.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/routes/v1/item/__tests__/items_update.integration.test.ts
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
const SERVICE_CLIENT = `itu-svc-${run}`;
const PORTAL_CLIENT = `itu-portal-${run}`;
const NARROWED_CLIENT = `itu-qr-${run}`;
const KID = 'items-update-test-key';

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
const { consent_record } = await import('@api/db/postgres/schema');
const { items } = await import('@dpg/database');
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount } = await import('@/services/accounts/account_store');
const { createSession } = await import('@/services/auth/browser_session');
const { apiConfig, databasesConfig, keycloakConfig } = await import('@/config');
const { redis } = await import('@api/db/secondary/redis');
const { generateMinimalItemState, resolveBindings } = await import('../../__tests__/integration_helpers');
const { default: accounts_routes } = await import('../../accounts/accounts_routes');
const { default: items_routes } = await import('../items_routes');
const { default: legacy_item_routes } = await import('../legacy_item_routes');
const { registerRouteAccess } = await import('@/plugins/route_access');

const orgIds: string[] = [];
const accountIds: string[] = [];
let app: FastifyInstance;
let serviceAccountId = '';
let serviceOrg = '';
let aggA = '';
let aggB = '';
let network = '';
let domain = '';
let itemType = '';
let itemState: Record<string, unknown> = {};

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
  ...(org === serviceOrg ? {} : { 'x-acting-coordinator-id': COORDINATOR }),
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

const createAsOrg = async (org: string, accountId: string, extra: Record<string, unknown> = {}) => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/items',
    headers: await asCoordinator(org),
    payload: { account_id: accountId, item_network: network, item_domain: domain, item_type: itemType, item_state: itemState, ...extra },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().item_id as string;
};

const MERGE_PATCH = 'application/merge-patch+json';

const readRow = async (itemId: string) => {
  const [row] = await db.select().from(items).where(eq(items.item_id, itemId));
  return row;
};

/** The item's current strong ETag, as `POST /items` and `PATCH` answer it. */
const etagOf = async (itemId: string) => `"${(await readRow(itemId))?.version}"`;

const patchItem = (
  headers: Caller,
  itemId: string,
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
) =>
  app.inject({
    method: 'PATCH',
    url: `/api/v1/items/${itemId}`,
    headers: { 'content-type': MERGE_PATCH, ...headers, ...extra },
    payload: JSON.stringify(body),
  });

const deleteItem = (headers: Caller, itemId: string, extra: Record<string, string> = {}) =>
  app.inject({ method: 'DELETE', url: `/api/v1/items/${itemId}`, headers: { ...headers, ...extra } });

const changeLifecycle = (headers: Caller, itemId: string, action: string, extra: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/items/${itemId}/lifecycle`,
    headers: { ...headers, ...extra },
    payload: { action },
  });

/** A guardian's minor profile: the owner creates it, it stays draft. */
const createMinorAsOwner = async (ownerId: string) => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/items',
    headers: await ownerSession(ownerId),
    payload: {
      item_network: network,
      item_domain: domain,
      item_type: itemType,
      item_state: itemState,
      consent,
      subject_birth_year: new Date().getUTCFullYear() - 10,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().item_id as string;
};

describeIf('PATCH, DELETE /items/{item_id} and POST /items/{item_id}/lifecycle (integration, #1100)', () => {
  beforeAll(async () => {
    const bindings = await resolveBindings();
    network = bindings.primary.network;
    domain = bindings.primary.domain;
    itemType = bindings.primary.item_type;
    itemState = generateMinimalItemState(bindings.primary.schema);

    serviceAccountId = randomUUID();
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
    aggA = await seedOrg(`itu-a-${run}`, 'aggregator');
    aggB = await seedOrg(`itu-b-${run}`, 'aggregator');

    app = Fastify({ logger: { level: 'error' } }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(accounts_routes, { prefix: '/api/v1/users' });
    await app.register(items_routes, { prefix: '/api/v1/items' });
    await app.register(legacy_item_routes, { prefix: '/api/v1/item' });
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
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
      await db.delete(items).where(inArray(items.created_by, accountIds));
    }
    if (orgIds.length > 0) await db.delete(member).where(inArray(member.organizationId, orgIds));
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
  });

  describe('PATCH /items/{item_id} (I4)', () => {
    it('owner patches their own item: 200 bare item, version bumped, new ETag', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const before = await readRow(itemId);
      const res = await patchItem(await ownerSession(ownerId), itemId, { item_state: itemState }, {
        'if-match': `"${before?.version}"`,
      });
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json).toMatchObject({ item_id: itemId, created_by: ownerId, version: (before?.version ?? 0) + 1 });
      expect(json).not.toHaveProperty('item_private_state');
      expect(json).not.toHaveProperty('item');
      expect(res.headers.etag).toBe(`"${(before?.version ?? 0) + 1}"`);
    });

    it('accepts the representation ETag from GET /items/{item_id}', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const owner = await ownerSession(ownerId);
      const read = await app.inject({ method: 'GET', url: `/api/v1/items/${itemId}`, headers: owner });
      expect(read.statusCode, read.body).toBe(200);
      const res = await patchItem(owner, itemId, { item_state: itemState }, { 'if-match': String(read.headers.etag) });
      expect(res.statusCode, res.body).toBe(200);
    });

    it('`*` matches an existing item', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await patchItem(await ownerSession(ownerId), itemId, { item_state: itemState }, { 'if-match': '*' });
      expect(res.statusCode, res.body).toBe(200);
    });

    it('an owner patching another person’s item gets 404', async () => {
      const ownerId = await seededParticipant();
      const otherId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await patchItem(await ownerSession(otherId), itemId, { item_state: itemState }, {
        'if-match': await etagOf(itemId),
      });
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json()).toMatchObject({ error: 'ITEM_NOT_FOUND', code: 'item_not_found' });
    });

    it('the custodian org patches the item it holds', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const res = await patchItem(await asCoordinator(aggA), itemId, { item_state: itemState }, {
        'if-match': await etagOf(itemId),
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ item_id: itemId, created_by: accountId });
    });

    it('an org outside reach gets 404, and 503 when the tree cannot answer', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      const etag = await etagOf(itemId);
      const outside = await patchItem(await asCoordinator(aggB), itemId, { item_state: itemState }, { 'if-match': etag });
      expect(outside.statusCode, outside.body).toBe(404);
      treeDown = true;
      const down = await patchItem(await asOrgOwner(aggB), itemId, { item_state: itemState }, { 'if-match': etag });
      expect(down.statusCode, down.body).toBe(503);
      expect(down.json()).toMatchObject({ error: 'PERMISSIONS_UNAVAILABLE' });
      expect((await readRow(itemId))?.version).toBe(Number(etag.slice(1, -1)));
    });

    it('an org patching a minor’s profile gets 404, as on the reads', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId, { subject_birth_year: new Date().getUTCFullYear() - 10 });
      const res = await patchItem(await asCoordinator(aggA), itemId, { item_state: itemState }, {
        'if-match': await etagOf(itemId),
      });
      expect(res.statusCode, res.body).toBe(404);
    });

    it('refuses a body that is not application/merge-patch+json with 415', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await patchItem(await ownerSession(ownerId), itemId, { item_state: itemState }, {
        'content-type': 'application/json',
        'if-match': await etagOf(itemId),
      });
      expect(res.statusCode, res.body).toBe(415);
      expect(res.json()).toMatchObject({ error: 'UNSUPPORTED_MEDIA_TYPE' });
    });

    it('needs If-Match: 428 IF_MATCH_REQUIRED without it', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await patchItem(await ownerSession(ownerId), itemId, { item_state: itemState });
      expect(res.statusCode, res.body).toBe(428);
      expect(res.json()).toMatchObject({ error: 'IF_MATCH_REQUIRED', code: 'if_match_required' });
    });

    it('a stale or weak If-Match is 412 VERSION_MISMATCH and writes nothing', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const version = (await readRow(itemId))?.version ?? 0;
      const owner = await ownerSession(ownerId);
      for (const tag of [`"${version + 7}"`, `W/"${version}"`, 'garbage']) {
        const res = await patchItem(owner, itemId, { item_state: itemState }, { 'if-match': tag });
        expect(res.statusCode, `${tag}: ${res.body}`).toBe(412);
        expect(res.json()).toMatchObject({ error: 'VERSION_MISMATCH', code: 'version_mismatch' });
      }
      expect((await readRow(itemId))?.version).toBe(version);
    });

    it('two writes from the same version: one lands, the other is 412', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const etag = await etagOf(itemId);
      const owner = await ownerSession(ownerId);
      const [a, b] = await Promise.all([
        patchItem(owner, itemId, { item_state: itemState }, { 'if-match': etag }),
        patchItem(owner, itemId, { item_state: itemState }, { 'if-match': etag }),
      ]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 412]);
      expect((await readRow(itemId))?.version).toBe(Number(etag.slice(1, -1)) + 1);
    });

    it('a retired item is 409 ITEM_RETIRED', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const owner = await ownerSession(ownerId);
      expect((await changeLifecycle(owner, itemId, 'retire')).statusCode).toBe(200);
      const res = await patchItem(owner, itemId, { item_state: itemState }, { 'if-match': await etagOf(itemId) });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'ITEM_RETIRED' });
    });

    it('a non-editable or unknown field is 400 and writes nothing (#1149)', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const owner = await ownerSession(ownerId);
      const version = (await readRow(itemId))?.version ?? 0;
      for (const body of [
        { item_schema_url: 'https://cfg.test/schema/profile_1.0' },
        { item_state: itemState, lifecycle_status: 'live' },
        { not_a_column: 1 },
      ]) {
        const res = await patchItem(owner, itemId, body, { 'if-match': await etagOf(itemId) });
        expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(400);
      }
      expect((await readRow(itemId))?.version).toBe(version);
    });

    it('an invalid item_state is 422 INVALID_ITEM_STATE', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await patchItem(await ownerSession(ownerId), itemId, { item_state: { not_a_field: 1 } }, {
        'if-match': await etagOf(itemId),
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ error: 'INVALID_ITEM_STATE' });
    });
  });

  // The network-wide scope of a network_service token is for reads and the
  // lifecycle bypass only; edits and deletes stay where they were.
  describe('network_service service token on PATCH and DELETE', () => {
    const asNetworkService = async (): Promise<Caller> => ({
      authorization: `Bearer ${await mint({ azp: SERVICE_CLIENT }, ['account'])}`,
      'x-acting-org-id': serviceOrg,
    });

    it('cannot patch another account’s profile: 404', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const version = (await readRow(itemId))?.version;
      const res = await patchItem(await asNetworkService(), itemId, { item_state: itemState }, { 'if-match': '*' });
      expect(res.statusCode, res.body).toBe(404);
      expect((await readRow(itemId))?.version).toBe(version);
    });

    it('cannot delete another account’s draft: 404', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      expect((await readRow(itemId))?.lifecycle_status).toBe('draft');
      const res = await deleteItem(await asNetworkService(), itemId, { 'if-match': '*' });
      expect(res.statusCode, res.body).toBe(404);
      expect(await readRow(itemId)).toBeDefined();
    });
  });

  describe('DELETE /items/{item_id} (I5)', () => {
    it('owner deletes their own draft: 204, row gone', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createMinorAsOwner(ownerId);
      expect((await readRow(itemId))?.lifecycle_status).toBe('draft');
      const res = await deleteItem(await ownerSession(ownerId), itemId, { 'if-match': await etagOf(itemId) });
      expect(res.statusCode, res.body).toBe(204);
      expect(await readRow(itemId)).toBeUndefined();
    });

    it('a live item is 409 ITEM_NOT_DRAFT and stays', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      expect((await readRow(itemId))?.lifecycle_status).toBe('live');
      const res = await deleteItem(await ownerSession(ownerId), itemId, { 'if-match': await etagOf(itemId) });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'ITEM_NOT_DRAFT', code: 'item_not_draft' });
      expect(await readRow(itemId)).toBeDefined();
    });

    it('needs If-Match: 428 without, 412 stale', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createMinorAsOwner(ownerId);
      const owner = await ownerSession(ownerId);
      expect((await deleteItem(owner, itemId)).statusCode).toBe(428);
      expect((await deleteItem(owner, itemId, { 'if-match': '"999999"' })).statusCode).toBe(412);
      expect(await readRow(itemId)).toBeDefined();
    });

    it('the custodian org deletes a draft it holds; an org outside reach gets 404', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      expect((await readRow(itemId))?.lifecycle_status).toBe('draft');
      const etag = await etagOf(itemId);
      expect((await deleteItem(await asCoordinator(aggB), itemId, { 'if-match': etag })).statusCode).toBe(404);
      const res = await deleteItem(await asCoordinator(aggA), itemId, { 'if-match': etag });
      expect(res.statusCode, res.body).toBe(204);
      expect(await readRow(itemId)).toBeUndefined();
    });

    it('another owner gets 404', async () => {
      const ownerId = await seededParticipant();
      const otherId = await seededParticipant();
      const itemId = await createMinorAsOwner(ownerId);
      const res = await deleteItem(await ownerSession(otherId), itemId, { 'if-match': await etagOf(itemId) });
      expect(res.statusCode, res.body).toBe(404);
    });
  });

  describe('POST /items/{item_id}/lifecycle (I6)', () => {
    it('owner pauses their own live item: 200 bare item with ETag', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await changeLifecycle(await ownerSession(ownerId), itemId, 'pause');
      expect(res.statusCode, res.body).toBe(200);
      const row = await readRow(itemId);
      expect(res.json()).toMatchObject({ item_id: itemId, lifecycle_status: 'paused', version: row?.version });
      expect(res.json()).not.toHaveProperty('item_private_state');
      expect(res.headers.etag).toBe(`"${row?.version}"`);
    });

    it('an owner changing another person’s item gets 404', async () => {
      const ownerId = await seededParticipant();
      const otherId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await changeLifecycle(await ownerSession(otherId), itemId, 'pause');
      expect(res.statusCode, res.body).toBe(404);
      expect((await readRow(itemId))?.lifecycle_status).toBe('live');
    });

    it('an invalid transition is 409 INVALID_TRANSITION', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await changeLifecycle(await ownerSession(ownerId), itemId, 'unpause');
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'INVALID_TRANSITION', code: 'invalid_transition' });
    });

    it('a retired item is 409 ITEM_RETIRED', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const owner = await ownerSession(ownerId);
      expect((await changeLifecycle(owner, itemId, 'retire')).statusCode).toBe(200);
      const res = await changeLifecycle(owner, itemId, 'pause');
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'ITEM_RETIRED' });
    });

    it('the custodian org retires the item it holds; an org outside reach gets 404', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId);
      expect((await changeLifecycle(await asCoordinator(aggB), itemId, 'retire')).statusCode).toBe(404);
      const res = await changeLifecycle(await asCoordinator(aggA), itemId, 'retire');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ item_id: itemId, lifecycle_status: 'retired' });
    });

    it('a network_service org on its own service token changes any item (today’s bypass)', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await changeLifecycle(
        { authorization: `Bearer ${await mint({ azp: SERVICE_CLIENT }, ['account'])}`, 'x-acting-org-id': serviceOrg },
        itemId,
        'pause',
      );
      expect(res.statusCode, res.body).toBe(200);
      expect((await readRow(itemId))?.lifecycle_status).toBe('paused');
    });

    it('a service account that is not a member of the network_service org it names changes nothing', async () => {
      const itemId = await createAsOwner(await seededParticipant());
      const otherOrg = await seedOrg(`itu-non-member-${run}`, 'network_service');
      const headers = {
        authorization: `Bearer ${await mint({ azp: SERVICE_CLIENT }, ['account'])}`,
        'x-acting-org-id': otherOrg,
      };
      const events = async () =>
        (await redis.xrange(databasesConfig.ingest_stream, '-', '+')).filter(([, fields]) => fields.includes(itemId)).length;
      const before = { row: await readRow(itemId), events: await events() };
      expect(before.events).toBeGreaterThan(0);

      const key = { 'idempotency-key': `lc-${randomUUID()}` };
      const refusal = { status: 403, code: 'acting_org_not_member', error: 'ACTING_ORG_NOT_MEMBER' };
      for (const [id, action] of [[itemId, 'pause'], [itemId, 'unpause'], [itemId, 'retire'], [randomUUID(), 'pause']] as const) {
        const res = await changeLifecycle(headers, id, action, key);
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json()).toMatchObject(refusal);
      }
      expect({ row: await readRow(itemId), events: await events() }).toEqual(before);

      // The same key works once the account is a member: the refusal was not stored.
      await db.insert(member).values({
        id: `mem_${randomUUID()}`,
        organizationId: otherOrg,
        userId: serviceAccountId,
        role: 'member',
        createdAt: new Date(),
      });
      const res = await changeLifecycle(headers, itemId, 'pause', key);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers).not.toHaveProperty('idempotent-replayed');
      expect((await readRow(itemId))?.lifecycle_status).toBe('paused');
      expect(await events()).toBe(before.events + 1);
    });

    it('an aggregator changing a minor’s profile gets 404, as on the reads', async () => {
      const accountId = await accountVia(await asCoordinator(aggA));
      const itemId = await createAsOrg(aggA, accountId, { subject_birth_year: new Date().getUTCFullYear() - 10 });
      const res = await changeLifecycle(await asCoordinator(aggA), itemId, 'retire');
      expect(res.statusCode, res.body).toBe(404);
      expect((await readRow(itemId))?.lifecycle_status).toBe('draft');
    });

    it('replays an Idempotency-Key retry without a second change', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const owner = await ownerSession(ownerId);
      const key = { 'idempotency-key': `lc-${randomUUID()}` };
      const first = await changeLifecycle(owner, itemId, 'pause', key);
      expect(first.statusCode, first.body).toBe(200);
      const version = (await readRow(itemId))?.version;
      const retry = await changeLifecycle(owner, itemId, 'pause', key);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toEqual(first.json());
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(retry.headers.etag).toBe(first.headers.etag);
      expect((await readRow(itemId))?.version).toBe(version);
    });

    it('a retry sent while the first is still running converges on the first 200', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const owner = await ownerSession(ownerId);
      const key = { 'idempotency-key': `lc-${randomUUID()}` };
      const [a, b] = await Promise.all([
        changeLifecycle(owner, itemId, 'pause', key),
        changeLifecycle(owner, itemId, 'pause', key),
      ]);
      expect([a.statusCode, b.statusCode], `${a.body} ${b.body}`).toEqual([200, 200]);
      expect(a.json()).toEqual(b.json());
    });

    it('the same key on another item is not a replay of the first', async () => {
      const ownerId = await seededParticipant();
      const owner = await ownerSession(ownerId);
      const first = await createAsOwner(ownerId);
      const second = await createAsOwner(ownerId);
      const key = { 'idempotency-key': `lc-${randomUUID()}` };
      expect((await changeLifecycle(owner, first, 'pause', key)).statusCode).toBe(200);
      const res = await changeLifecycle(owner, second, 'pause', key);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ item_id: second, lifecycle_status: 'paused' });
    });
  });

  // signals-dpg#1266: kept for voice bots until the rollover ends.
  describe('POST /item/lifecycle (voice bots)', () => {
    const asBot = async (org = serviceOrg): Promise<Caller> => ({
      authorization: `Bearer ${await mint({ azp: SERVICE_CLIENT }, ['account'])}`,
      'x-acting-org-id': org,
    });
    const change = (headers: Caller, itemId: string, action: string) =>
      app.inject({ method: 'POST', url: '/api/v1/item/lifecycle', headers, payload: { item_id: itemId, action } });
    const statusOf = async (itemId: string) => (await readRow(itemId))?.lifecycle_status;
    /** The operations published to the search index for the item, oldest first. */
    const published = async (itemId: string) =>
      (await redis.xrange(databasesConfig.ingest_stream, '-', '+'))
        .map(([, fields]) => fields)
        .filter((fields) => fields[fields.indexOf('item_id') + 1] === itemId)
        .map((fields) => fields[fields.indexOf('op') + 1]);

    it('pauses, then unpauses, a person’s listing, and tells the search index each time', async () => {
      const itemId = await createAsOwner(await seededParticipant());
      const before = (await published(itemId)).length;

      const paused = await change(await asBot(), itemId, 'pause');
      expect(paused.statusCode, paused.body).toBe(200);
      expect(paused.json()).toEqual({ item_id: itemId, lifecycle_status: 'paused' });
      expect(await readRow(itemId)).toMatchObject({ lifecycle_status: 'paused', updated_by: `service:${SERVICE_CLIENT}` });
      expect((await published(itemId)).slice(before)).toEqual(['upsert']);

      const resumed = await change(await asBot(), itemId, 'unpause');
      expect(resumed.statusCode, resumed.body).toBe(200);
      expect(resumed.json()).toEqual({ item_id: itemId, lifecycle_status: 'live' });
      expect(await statusOf(itemId)).toBe('live');
      expect((await published(itemId)).slice(before)).toEqual(['upsert', 'upsert']);
    });

    it('does not retire a listing: 400, still live, nothing sent to the search index', async () => {
      const itemId = await createAsOwner(await seededParticipant());
      const before = (await published(itemId)).length;
      const res = await change(await asBot(), itemId, 'retire');
      expect(res.statusCode, res.body).toBe(400);
      expect(await statusOf(itemId)).toBe('live');
      expect((await published(itemId)).slice(before)).toEqual([]);
    });

    it('refuses a signed-in person, on their own listing too', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const res = await change(await ownerSession(ownerId), itemId, 'pause');
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ error: 'SERVICE_CALLER_REQUIRED' });
      expect(await statusOf(itemId)).toBe('live');
    });

    it('refuses an aggregator, on a listing it holds too', async () => {
      const itemId = await createAsOrg(aggA, await accountVia(await asCoordinator(aggA)), { consent });
      const coordinator = { 'x-acting-coordinator-id': COORDINATOR };
      for (const headers of [{ ...(await asBot(aggA)), ...coordinator }, await asBot(aggB)]) {
        const res = await change(headers, itemId, 'pause');
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json()).toMatchObject({ error: 'ITEM_NOT_OWNED_BY_USER' });
      }
      const forwarded = await change(await asCoordinator(aggA), itemId, 'pause');
      expect(forwarded.statusCode, forwarded.body).toBe(403);
      expect(await statusOf(itemId)).not.toBe('paused');
    });

    it('refuses a service that names no org', async () => {
      const itemId = await createAsOwner(await seededParticipant());
      const { authorization } = await asBot();
      const res = await change({ authorization: authorization ?? '' }, itemId, 'pause');
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ error: 'ITEM_NOT_OWNED_BY_USER' });
      expect(await statusOf(itemId)).toBe('live');
    });

    it('refuses a service that is not a member of the org it names, whether or not the item exists', async () => {
      const otherOrg = await seedOrg(`itu-other-${run}`, 'network_service');
      const bot = await asBot(otherOrg);
      const expectRefused = async (itemId: string, action: string) => {
        const res = await change(bot, itemId, action);
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json()).toMatchObject({ error: 'ACTING_ORG_NOT_MEMBER' });
      };
      const itemId = await createAsOwner(await seededParticipant());
      const before = (await published(itemId)).length;
      await expectRefused(itemId, 'pause');
      expect(await statusOf(itemId)).toBe('live');
      expect((await published(itemId)).slice(before)).toEqual([]);

      expect((await change(await asBot(), itemId, 'pause')).statusCode).toBe(200);
      const paused = (await published(itemId)).length;
      await expectRefused(itemId, 'unpause');
      expect(await statusOf(itemId)).toBe('paused');
      expect((await published(itemId)).slice(paused)).toEqual([]);

      await expectRefused(randomUUID(), 'pause');
    });

    // For a network_service org, as on POST /items/{item_id}/lifecycle: the
    // guardian's limit holds on the way back.
    it('a minor’s listing: paused; unpaused only within the guardian’s limit', async () => {
      const guardianId = await seededParticipant();
      const itemId = await createMinorAsOwner(guardianId);
      await db.update(items).set({ lifecycle_status: 'live' }).where(eq(items.item_id, itemId));
      expect((await change(await asBot(), itemId, 'pause')).json()).toEqual({ item_id: itemId, lifecycle_status: 'paused' });

      const cap = apiConfig.max_wards_per_guardian;
      await createMinorAsOwner(guardianId);
      Object.assign(apiConfig, { max_wards_per_guardian: 1 });
      try {
        const full = await change(await asBot(), itemId, 'unpause');
        expect(full.statusCode, full.body).toBe(409);
        expect(full.json()).toMatchObject({ error: 'GUARDIAN_WARD_LIMIT' });
        expect(await statusOf(itemId)).toBe('paused');
      } finally {
        Object.assign(apiConfig, { max_wards_per_guardian: cap });
      }

      const resumed = await change(await asBot(), itemId, 'unpause');
      expect(resumed.statusCode, resumed.body).toBe(200);
      expect(await statusOf(itemId)).toBe('live');
    });
  });

  // signals-dpg#1105, #1177: the old /item routes are gone.
  describe('/item routes removed', () => {
    it('PATCH, DELETE /item/:itemId and POST /item/custodian answer 404', async () => {
      const ownerId = await seededParticipant();
      const itemId = await createAsOwner(ownerId);
      const headers = await ownerSession(ownerId);
      for (const [method, url] of [
        ['PATCH', `/api/v1/item/${itemId}`],
        ['DELETE', `/api/v1/item/${itemId}`],
        ['POST', '/api/v1/item/custodian'],
      ] as const) {
        const res = await app.inject({ method, url, headers, payload: method === 'DELETE' ? undefined : { item_id: itemId } });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
      }
      expect(await readRow(itemId)).toBeDefined();
    });
  });
});

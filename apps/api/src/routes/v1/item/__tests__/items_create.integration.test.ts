/**
 * #1098 — `POST /api/v1/items` (I1) against real Postgres and Redis, a loopback
 * JWKS, a fake OPA and a real `sid` browser session, with `registerRouteAccess`
 * applied as in the app. Accounts are created through `POST /accounts` (A1),
 * the way the QR form and coordinators reach this route.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/routes/v1/item/__tests__/items_create.integration.test.ts
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

vi.mock('@/utils/notificationClient', () => ({ getNotificationClient: () => undefined }));

const lifecycleEvents: Array<{ itemId: string; lifecycleStatus: string }> = [];
vi.mock('@/notifications/notify_item_lifecycle', () => ({
  dispatchItemLifecycleNotification: async (event: { itemId: string; lifecycleStatus: string }) => {
    lifecycleEvents.push({ itemId: event.itemId, lifecycleStatus: event.lifecycleStatus });
  },
}));

// Per-test domain profile limits, layered over whatever network CI serves.
let profileLimits: { live: number; total: number } | undefined;
vi.mock('@/network_configs', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/network_configs')>();
  return {
    ...real,
    getNetworkConfigById: async (id: string) => {
      const cfg = await real.getNetworkConfigById(id);
      if (profileLimits === undefined) return cfg;
      const limits = profileLimits;
      return { ...cfg, domains: cfg.domains.map((d) => ({ ...d, profile_limits: limits })) };
    },
  };
});

// Fails the org-path consent write inside the create transaction when set.
let failParticipantConsent = false;
vi.mock('@/services/participant_consent', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/participant_consent')>();
  return {
    ...real,
    recordParticipantConsent: async (...args: Parameters<typeof real.recordParticipantConsent>) => {
      if (failParticipantConsent) throw new Error('consent ledger unavailable');
      return real.recordParticipantConsent(...args);
    },
  };
});

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const SERVICE_CLIENT = `itm-svc-${run}`;
const PORTAL_CLIENT = `itm-portal-${run}`;
const NARROWED_CLIENT = `itm-qr-${run}`;
const KID = 'items-test-key';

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

let opaResult: unknown = { allow: true, reasons: [], mode: 'enforce' };
const orgTree = new Map<string, { parent: string | null; type: string; ancestors: string[] }>();
const opaServer: Server = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/v1/data/org_tree/')) {
    const node = orgTree.get(decodeURIComponent(req.url.slice('/v1/data/org_tree/'.length)));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(node ? { result: node } : {}));
    return;
  }
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: opaResult }));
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
const { keycloakConfig } = await import('@/config');
const { generateMinimalItemState, resolveBindings } = await import('../../__tests__/integration_helpers');
const { default: accounts_routes } = await import('../../accounts/accounts_routes');
const { default: items_routes } = await import('../items_routes');
const { registerRouteAccess } = await import('@/plugins/route_access');

const orgIds: string[] = [];
const accountIds: string[] = [];
let app: FastifyInstance;
let serviceOrg = '';
let aggA = '';
let narrowedOrg = '';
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

const serviceToken = (client: string) => mint({ azp: client }, ['account']);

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

const asService = async (org: string): Promise<Caller> => ({
  authorization: `Bearer ${await serviceToken(SERVICE_CLIENT)}`,
  'x-acting-org-id': org,
  ...(org === serviceOrg ? {} : { 'x-acting-coordinator-id': COORDINATOR }),
});
const asNarrowed = async (): Promise<Caller> => ({
  authorization: `Bearer ${await serviceToken(NARROWED_CLIENT)}`,
  'x-acting-org-id': narrowedOrg,
  'x-acting-coordinator-id': COORDINATOR,
});
const asCoordinator = async (org: string, coordinator = COORDINATOR): Promise<Caller> => ({
  authorization: `Bearer ${await mint(
    { azp: PORTAL_CLIENT, user_id: coordinator, signals_acting_orgs: [org], roles: ['coordinator'] },
    ['aggregator-api', 'signals-api'],
  )}`,
});

const postItem = (headers: Caller, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/v1/items', headers, payload });

const consent = { category: 'profile_creation', version: 1 };
const itemBody = (overrides: Record<string, unknown> = {}) => ({
  item_network: network,
  item_domain: domain,
  item_type: itemType,
  item_state: itemState,
  ...overrides,
});

/** An account with terms and privacy accepted, made through A1 by `org`. */
const accountVia = async (caller: Caller, age = 30) => {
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
      age,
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

const seededParticipant = async (age: number | null) => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'participant', ...(age === null ? {} : { account: { age } }) });
  accountIds.push(id);
  return id;
};

const readItem = async (itemId: string) => {
  const [row] = await db.select().from(items).where(eq(items.item_id, itemId));
  return row;
};

const profileConsentRows = (itemId: string) =>
  db
    .select({
      id: consent_record.id,
      userId: consent_record.userId,
      brand: consent_record.brand,
      metadata: consent_record.metadata,
    })
    .from(consent_record)
    .where(and(eq(consent_record.itemId, itemId), eq(consent_record.consentCategory, 'profile_creation')));

describeIf('POST /items (integration, #1098)', () => {
  beforeAll(async () => {
    const bindings = await resolveBindings();
    network = bindings.primary.network;
    domain = bindings.primary.domain;
    itemType = bindings.primary.item_type;
    itemState = generateMinimalItemState(bindings.primary.schema);

    for (const [client, type, holder] of [
      [SERVICE_CLIENT, 'network_service', 'service'],
      [NARROWED_CLIENT, 'network_service', 'narrowed'],
    ] as const) {
      const userId = randomUUID();
      await seedAccount(userId, { accountType: 'service' });
      accountIds.push(userId);
      const org = await seedOrg(client, type);
      await db.insert(member).values({
        id: `mem_${randomUUID()}`,
        organizationId: org,
        userId,
        role: 'service',
        createdAt: new Date(),
      });
      if (holder === 'service') serviceOrg = org;
    }
    narrowedOrg = await seedOrg(`itm-n-${run}`, 'aggregator');
    aggA = await seedOrg(`itm-a-${run}`, 'aggregator');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(accounts_routes, { prefix: '/api/v1/users' });
    await app.register(items_routes, { prefix: '/api/v1/items' });
    await app.ready();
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

  describe('owner (cookie session)', () => {
    it('creates an adult’s own profile: 201 bare item, Location, ETag, consent row, live', async () => {
      const ownerId = await seededParticipant(30);
      const res = await postItem(await ownerSession(ownerId), itemBody({ consent }));
      expect(res.statusCode, res.body).toBe(201);
      const json = res.json();
      expect(res.headers.location).toBe(`/api/v1/items/${json.item_id}`);
      const row = await readItem(json.item_id);
      expect(res.headers.etag).toBe(`"${row?.version}"`);
      expect(json).toMatchObject({ item_id: json.item_id, created_by: ownerId, lifecycle_status: 'live' });
      expect(json).not.toHaveProperty('item_private_state');
      expect(json).not.toHaveProperty('custodian_org_id');
      expect(row?.created_by).toBe(ownerId);
      expect(row?.updated_by).toBe(`account:${ownerId}`);
      const rows = await profileConsentRows(json.item_id);
      expect(rows.map((r) => r.userId)).toEqual([ownerId]);
    });

    it('creates a guardian’s minor profile (D10): draft, subject_birth_year stored', async () => {
      const ownerId = await seededParticipant(40);
      const year = new Date().getUTCFullYear() - 10;
      const res = await postItem(await ownerSession(ownerId), itemBody({ consent, subject_birth_year: year }));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().lifecycle_status).toBe('draft');
      expect((await readItem(res.json().item_id))?.subject_birth_year).toBe(year);
    });

    it('refuses a consent-less create on a consent-gated domain with 422 CONSENT_REQUIRED', async () => {
      const ownerId = await seededParticipant(30);
      const res = await postItem(await ownerSession(ownerId), itemBody());
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ error: 'CONSENT_REQUIRED', code: 'consent_required' });
    });

    it('refuses an invalid item_state with 422 INVALID_ITEM_STATE', async () => {
      const ownerId = await seededParticipant(30);
      const res = await postItem(
        await ownerSession(ownerId),
        itemBody({ consent, item_type: 'no_such_type_1.0' }),
      );
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error).toBe('INVALID_ITEM_STATE');
    });

    it('names the failing item_state field in errors[] on 422 INVALID_ITEM_STATE', async () => {
      const ownerId = await seededParticipant(30);
      // An optional field: the server leaves the schema's required keys to the form.
      const field = 'workExperience';
      const res = await postItem(
        await ownerSession(ownerId),
        itemBody({ consent, item_state: { ...itemState, [field]: 12345 } }),
      );
      expect(res.statusCode, res.body).toBe(422);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(res.json().errors).toContainEqual(expect.objectContaining({ pointer: `/item_state/${field}` }));
    });

    it('refuses created_by in the body (G8)', async () => {
      const ownerId = await seededParticipant(30);
      const other = await seededParticipant(30);
      const res = await postItem(await ownerSession(ownerId), itemBody({ consent, created_by: other }));
      expect(res.statusCode, res.body).toBe(400);
    });

    it('answers an account_id that is not the owner’s with 404 ACCOUNT_NOT_FOUND', async () => {
      const ownerId = await seededParticipant(30);
      const other = await seededParticipant(30);
      const res = await postItem(await ownerSession(ownerId), itemBody({ consent, account_id: other }));
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().error).toBe('ACCOUNT_NOT_FOUND');
    });

    it('returns the same item with Location on an Idempotency-Key retry', async () => {
      const ownerId = await seededParticipant(30);
      const headers = { ...(await ownerSession(ownerId)), 'idempotency-key': randomUUID() };
      const first = await postItem(headers, itemBody({ consent }));
      expect(first.statusCode, first.body).toBe(201);
      const second = await postItem(headers, itemBody({ consent }));
      expect(second.statusCode, second.body).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.json().item_id).toBe(first.json().item_id);
      expect(second.headers.location).toBe(`/api/v1/items/${first.json().item_id}`);
      expect(first.headers.etag).toBeDefined();
      expect(second.headers.etag).toBe(first.headers.etag);
      const owned = await db.select({ id: items.item_id }).from(items).where(eq(items.created_by, ownerId));
      expect(owned).toHaveLength(1);
    });

    it('answers a reused Idempotency-Key with a different body with 422 IDEMPOTENCY_KEY_REUSED', async () => {
      const ownerId = await seededParticipant(30);
      const headers = { ...(await ownerSession(ownerId)), 'idempotency-key': randomUUID() };
      expect((await postItem(headers, itemBody({ consent }))).statusCode).toBe(201);
      const reused = await postItem(headers, itemBody({ consent, item_type: itemType, item_state: { ...itemState, workExperience: 'other' } }));
      expect(reused.statusCode, reused.body).toBe(422);
      expect(reused.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(reused.json()).toMatchObject({ error: 'IDEMPOTENCY_KEY_REUSED', code: 'idempotency_key_reused' });
      expect(typeof reused.json().request_id).toBe('string');
    });

    it('answers a malformed Idempotency-Key with 400 problem+json', async () => {
      const ownerId = await seededParticipant(30);
      const headers = { ...(await ownerSession(ownerId)), 'idempotency-key': 'bad key with spaces' };
      const res = await postItem(headers, itemBody({ consent }));
      expect(res.statusCode, res.body).toBe(400);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(res.json()).toMatchObject({ error: 'INVALID_IDEMPOTENCY_KEY', code: 'invalid_idempotency_key' });
    });
  });

  describe('org callers', () => {
    it('lets a coordinator with profiles.onboard create: custodian = org, source_id kept', async () => {
      opaResult = { allow: true, reasons: [], mode: 'enforce' };
      const accountId = await accountVia(await asService(aggA));
      const res = await postItem(
        await asCoordinator(aggA),
        itemBody({ account_id: accountId, source_id: `batch-${run}`, consent }),
      );
      expect(res.statusCode, res.body).toBe(201);
      const row = await readItem(res.json().item_id);
      expect(row?.created_by).toBe(accountId);
      expect(row?.custodian_org_id).toBe(aggA);
      expect(row?.source_id).toBe(`batch-${run}`);
      expect(row?.lifecycle_status).toBe('live');
      expect((await profileConsentRows(res.json().item_id)).map((r) => r.userId)).toEqual([accountId]);
    });

    it('records no consent when the caller org did not onboard the account: 201 draft', async () => {
      const accountId = await accountVia(await asNarrowed());
      const res = await postItem(await asService(aggA), itemBody({ account_id: accountId, consent }));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().lifecycle_status).toBe('draft');
      expect(await profileConsentRows(res.json().item_id)).toHaveLength(0);
    });

    it('lets a network service record consent for an account another org onboarded', async () => {
      const accountId = await accountVia(await asNarrowed());
      const res = await postItem(await asService(serviceOrg), itemBody({ account_id: accountId, consent }));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().lifecycle_status).toBe('live');
      expect((await profileConsentRows(res.json().item_id)).map((r) => r.userId)).toEqual([accountId]);
    });

    it('records the channel the org caller names, and null brand', async () => {
      const accountId = await accountVia(await asService(aggA));
      const res = await postItem(
        await asService(aggA),
        itemBody({ account_id: accountId, channel: 'voice', consent: { ...consent, brand: `brand-${run}` } }),
      );
      expect(res.statusCode, res.body).toBe(201);
      const [row] = await profileConsentRows(res.json().item_id);
      expect(row?.metadata).toMatchObject({ channel: 'voice' });
      expect(row?.brand).toBeNull();
    });

    it('records bulk when an org caller names no channel', async () => {
      const accountId = await accountVia(await asService(aggA));
      const res = await postItem(await asService(aggA), itemBody({ account_id: accountId, consent }));
      expect(res.statusCode, res.body).toBe(201);
      const [row] = await profileConsentRows(res.json().item_id);
      expect(row?.metadata).toMatchObject({ channel: 'bulk' });
    });

    it('always records link for the QR client, whatever channel it names', async () => {
      const accountId = await accountVia(await asNarrowed());
      const res = await postItem(await asNarrowed(), itemBody({ account_id: accountId, channel: 'voice', consent }));
      expect(res.statusCode, res.body).toBe(201);
      const [row] = await profileConsentRows(res.json().item_id);
      expect(row?.metadata).toMatchObject({ channel: 'link' });
    });

    it('refuses channel from an owner with 400', async () => {
      const ownerId = await seededParticipant(30);
      const res = await postItem(await ownerSession(ownerId), itemBody({ consent, channel: 'voice' }));
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toBe('FIELD_NOT_ALLOWED');
    });

    it('notifies with the status after the consent write (live, not draft)', async () => {
      const accountId = await accountVia(await asService(serviceOrg));
      const res = await postItem(await asService(serviceOrg), itemBody({ account_id: accountId, consent }));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().lifecycle_status).toBe('live');
      await vi.waitFor(() =>
        expect(lifecycleEvents).toContainEqual({ itemId: res.json().item_id, lifecycleStatus: 'live' }),
      );
    });

    it('refuses a coordinator without profiles.onboard with 403', async () => {
      const accountId = await accountVia(await asService(aggA));
      opaResult = { allow: false, reasons: ['no role'], mode: 'enforce' };
      try {
        const res = await postItem(await asCoordinator(aggA), itemBody({ account_id: accountId }));
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json().code).toBe('CAPABILITY_NOT_HELD');
        expect(await db.select().from(items).where(eq(items.created_by, accountId))).toHaveLength(0);
      } finally {
        opaResult = { allow: true, reasons: [], mode: 'enforce' };
      }
    });

    it('lets the QR client create, then answers 409 PROFILE_EXISTS with the item_id', async () => {
      const accountId = await accountVia(await asNarrowed());
      const first = await postItem(await asNarrowed(), itemBody({ account_id: accountId, consent }));
      expect(first.statusCode, first.body).toBe(201);
      expect((await readItem(first.json().item_id))?.custodian_org_id).toBe(narrowedOrg);

      const again = await postItem(await asNarrowed(), itemBody({ account_id: accountId, consent }));
      expect(again.statusCode, again.body).toBe(409);
      expect(again.json()).toMatchObject({
        error: 'PROFILE_EXISTS',
        code: 'profile_exists',
        errors: [{ code: 'profile_exists', item_id: first.json().item_id }],
      });
    });

    it('lets another org create its own profile under the same account (decision 3)', async () => {
      const accountId = await accountVia(await asNarrowed());
      expect((await postItem(await asNarrowed(), itemBody({ account_id: accountId }))).statusCode).toBe(201);
      const res = await postItem(await asService(aggA), itemBody({ account_id: accountId }));
      expect(res.statusCode, res.body).toBe(201);
      expect((await readItem(res.json().item_id))?.custodian_org_id).toBe(aggA);
    });

    it('lets a network service create with custodian = its org', async () => {
      const accountId = await accountVia(await asService(serviceOrg));
      const res = await postItem(await asService(serviceOrg), itemBody({ account_id: accountId }));
      expect(res.statusCode, res.body).toBe(201);
      expect((await readItem(res.json().item_id))?.custodian_org_id).toBe(serviceOrg);
    });

    it('answers a missing or unknown account_id with 404 ACCOUNT_NOT_FOUND', async () => {
      const missing = await postItem(await asService(aggA), itemBody());
      expect(missing.statusCode, missing.body).toBe(404);
      expect(missing.json().error).toBe('ACCOUNT_NOT_FOUND');
      const unknown = await postItem(await asService(aggA), itemBody({ account_id: randomUUID() }));
      expect(unknown.statusCode, unknown.body).toBe(404);
      expect(unknown.json()).toMatchObject({ error: 'ACCOUNT_NOT_FOUND', code: 'account_not_found' });
    });

    // Minors are not blocked here: the under-18 flow is being redesigned separately.
    it('creates a profile for an account whose stored age is under 18', async () => {
      const minorId = await seededParticipant(15);
      const res = await postItem(await asService(aggA), itemBody({ account_id: minorId }));
      expect(res.statusCode, res.body).toBe(201);
      expect((await readItem(res.json().item_id))?.created_by).toBe(minorId);
    });

    it('takes subject_birth_year from an org caller: the minor profile stays draft', async () => {
      const accountId = await accountVia(await asService(aggA));
      const year = new Date().getUTCFullYear() - 10;
      const res = await postItem(
        await asService(aggA),
        itemBody({ account_id: accountId, subject_birth_year: year, consent }),
      );
      expect(res.statusCode, res.body).toBe(201);
      const row = await readItem(res.json().item_id);
      expect(row).toMatchObject({ subject_birth_year: year, lifecycle_status: 'draft', custodian_org_id: aggA });
    });

    it('rolls the item back when the consent write fails: 500 CONSENT_WRITE_FAILED', async () => {
      const accountId = await accountVia(await asService(aggA));
      failParticipantConsent = true;
      try {
        const res = await postItem(await asService(aggA), itemBody({ account_id: accountId, consent }));
        expect(res.statusCode, res.body).toBe(500);
        expect(res.json().error).toBe('CONSENT_WRITE_FAILED');
      } finally {
        failParticipantConsent = false;
      }
      expect(await db.select().from(items).where(eq(items.created_by, accountId))).toHaveLength(0);
    });
  });

  describe('profile limits', () => {
    it('keeps a profile past the live limit in draft', async () => {
      profileLimits = { live: 1, total: 5 };
      try {
        const ownerId = await seededParticipant(30);
        const session = await ownerSession(ownerId);
        const first = await postItem(session, itemBody({ consent }));
        expect(first.json().lifecycle_status).toBe('live');
        const second = await postItem(session, itemBody({ consent }));
        expect(second.statusCode, second.body).toBe(201);
        expect(second.json().lifecycle_status).toBe('draft');
      } finally {
        profileLimits = undefined;
      }
    });

    it('refuses a profile past the total limit with 422 PROFILE_LIMIT_REACHED', async () => {
      profileLimits = { live: 1, total: 1 };
      try {
        const ownerId = await seededParticipant(30);
        const session = await ownerSession(ownerId);
        expect((await postItem(session, itemBody({ consent }))).statusCode).toBe(201);
        const res = await postItem(session, itemBody({ consent }));
        expect(res.statusCode, res.body).toBe(422);
        expect(res.json().error).toBe('PROFILE_LIMIT_REACHED');
      } finally {
        profileLimits = undefined;
      }
    });
  });
});

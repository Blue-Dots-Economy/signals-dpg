/**
 * #1097 — the users resource (`/api/v1/users`, and the deprecated `/api/v1/accounts`) against real Postgres and
 * Redis, real token verification against a loopback JWKS, a loopback fake OPA,
 * and a real browser session for the owner. The Keycloak admin call that mints
 * a new participant's realm identity is stubbed.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/routes/v1/accounts/__tests__/accounts.integration.test.ts
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const SERVICE_CLIENT = `acc-svc-${run}`;
const PORTAL_CLIENT = `acc-portal-${run}`;
const NARROWED_CLIENT = `acc-qr-${run}`;
const KID = 'accounts-test-key';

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
let opaInputs: unknown[] = [];
// The org tree aggregator-dpg's bundle carries: node by org id, read by checkOrgReach.
const orgTree = new Map<string, { parent: string | null; type: string; ancestors: string[] }>();
let orgTreeDown = false;
const opaServer: Server = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/v1/data/org_tree/')) {
    if (orgTreeDown) {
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
  req.on('data', (chunk: Buffer) => {
    body += chunk.toString();
  });
  req.on('end', () => {
    opaInputs.push(JSON.parse(body));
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
const { consent_record, idempotency_key } = await import('@api/db/postgres/schema');
const { items, ensureItemPartition } = await import('@dpg/database');
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount, findAccountById, findAccountByPhone } = await import('@/services/accounts/account_store');
const { createParticipantKeycloakIdentity } = await import('@/services/auth/participant_identity');
const { createSession } = await import('@/services/auth/browser_session');
const { keycloakConfig, apiConfig } = await import('@/config');
const { default: accounts_routes } = await import('../accounts_routes');
const { registerRouteAccess } = await import('@/plugins/route_access');

const orgIds: string[] = [];
const accountIds: string[] = [];
let app: FastifyInstance;
let serviceOrg = '';
let aggA = '';
let aggB = '';
let narrowedOrg = '';
let network = '';
let domain = '';

/** The coordinator every org call in this suite is for, unless it is an owner's login. */
const COORDINATOR = randomUUID();

// Org ids are bare uuids, as aggregator-dpg issues them; checkOrgReach refuses anything else.
const seedOrg = async (slug: string, type: string, parent: string | null = null) => {
  const id = randomUUID();
  orgTree.set(id, { parent, type, ancestors: parent ? [parent, ...(orgTree.get(parent)?.ancestors ?? [])] : [] });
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
const coordinatorToken = (org: string, coordinator = COORDINATOR) =>
  mint(
    { azp: PORTAL_CLIENT, user_id: coordinator, signals_acting_orgs: [org], roles: ['coordinator'] },
    ['aggregator-api', 'signals-api'],
  );

/** A browser session for a seeded participant, as `/session/callback` would store it. */
const ownerSession = async (accountId: string) => {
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

type Caller = Record<string, string>;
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
  authorization: `Bearer ${await coordinatorToken(org, coordinator)}`,
});
/** The org owner's login: no `user_id` claim, so it reaches the org and those below it. */
const asOrgOwner = async (org: string): Promise<Caller> => ({
  authorization: `Bearer ${await mint(
    { azp: PORTAL_CLIENT, signals_acting_orgs: [org], roles: ['org_admin'] },
    ['aggregator-api', 'signals-api'],
  )}`,
});

const send = (method: 'GET' | 'POST' | 'PATCH', url: string, headers: Caller, payload?: Record<string, unknown>) =>
  app.inject({ method, url: `/api/v1/users${url}`, headers, ...(payload === undefined ? {} : { payload }) });

const newPhone = () => `+9198${String(randomInt(10_000_000, 99_999_999))}`;

const createBody = (overrides: Record<string, unknown> = {}) => ({
  phone_number: newPhone(),
  name: 'Asha',
  channel: 'link',
  network,
  domain,
  ...overrides,
});

/** Creates an account through A1 and returns its id. */
const createAccountVia = async (caller: Caller, overrides: Record<string, unknown> = {}) => {
  const body = createBody(overrides);
  const res = await send('POST', '', caller, body);
  expect(res.statusCode, res.body).toBe(201);
  const id: string = res.json().account_id;
  accountIds.push(id);
  return { id, body };
};

const seedItem = async (accountId: string, custodian: string | null, subjectBirthYear?: number) => {
  await ensureItemPartition(db, network, domain);
  const [row] = await db
    .insert(items)
    .values({
      item_network: network,
      item_domain: domain,
      item_type: 'profile_1.0',
      item_instance_url: 'http://127.0.0.1:2742',
      item_schema_url: 'http://127.0.0.1:2742/schema',
      item_state: { name: 'Asha' },
      item_private_state: 'secret-blob',
      created_by: accountId,
      custodian_org_id: custodian,
      custodian_coordinator_id: custodian === null ? null : COORDINATOR,
      ...(subjectBirthYear === undefined ? {} : { subject_birth_year: subjectBirthYear }),
    })
    .returning({ item_id: items.item_id });
  if (!row) throw new Error('item seed failed');
  return row.item_id;
};

describeIf('accounts resource (integration, #1097)', () => {
  beforeAll(async () => {
    const first = apiConfig.served_domains[0];
    if (!first) throw new Error('SERVED_DOMAINS is empty');
    network = first.network;
    domain = first.domain;

    const serviceUserId = randomUUID();
    await seedAccount(serviceUserId, { accountType: 'service' });
    accountIds.push(serviceUserId);
    serviceOrg = await seedOrg(SERVICE_CLIENT, 'network_service');
    await db.insert(member).values({
      id: `mem_${randomUUID()}`,
      organizationId: serviceOrg,
      userId: serviceUserId,
      role: 'service',
      createdAt: new Date(),
    });
    const narrowedUserId = randomUUID();
    await seedAccount(narrowedUserId, { accountType: 'service' });
    accountIds.push(narrowedUserId);
    const narrowedServiceOrg = await seedOrg(NARROWED_CLIENT, 'network_service');
    narrowedOrg = await seedOrg(`acc-n-${run}`, 'aggregator');
    await db.insert(member).values({
      id: `mem_${randomUUID()}`,
      organizationId: narrowedServiceOrg,
      userId: narrowedUserId,
      role: 'service',
      createdAt: new Date(),
    });
    aggA = await seedOrg(`acc-a-${run}`, 'aggregator');
    aggB = await seedOrg(`acc-b-${run}`, 'aggregator');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(accounts_routes, { prefix: '/api/v1/users' });
    await app.register(accounts_routes, { prefix: '/api/v1/accounts', legacy: true });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (accountIds.length > 0) {
      await db.delete(items).where(inArray(items.created_by, accountIds));
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
    }
    if (orgIds.length > 0) await db.delete(member).where(inArray(member.organizationId, orgIds));
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
  });

  describe('POST /users (A1)', () => {
    it('creates an account for an org caller: 201, Location, ids and status only', async () => {
      const body = createBody({
        age: 30,
        consents: [
          { type: 'platform_terms', version: 1 },
          { type: 'privacy', version: 1 },
        ],
      });
      const res = await send('POST', '', await asService(aggA), body);
      expect(res.statusCode, res.body).toBe(201);
      const json = res.json();
      accountIds.push(json.account_id);
      expect(res.headers.location).toBe(`/api/v1/users/${json.account_id}`);
      expect(json).toEqual({
        account_id: json.account_id,
        created: true,
        terms_accepted: true,
        contact_verified: false,
        held_items: [],
      });
      const row = await findAccountById(json.account_id);
      expect(row?.onboardedByOrgId).toBe(aggA);
      expect(row?.age).toBe(30);
      expect(row?.onboardedVia).toBe('link');
    });

    it('finds the account on a retry: 200, same id, Location', async () => {
      const { id, body } = await createAccountVia(await asService(aggA));
      const res = await send('POST', '', await asService(aggA), body);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ account_id: id, created: false });
      expect(res.headers.location).toBe(`/api/v1/users/${id}`);
    });

    it('replays a stored response for the same Idempotency-Key', async () => {
      const caller = { ...(await asService(aggA)), 'idempotency-key': `acc-key-${run}` };
      const body = createBody();
      const first = await send('POST', '', caller, body);
      expect(first.statusCode).toBe(201);
      accountIds.push(first.json().account_id);
      const second = await send('POST', '', caller, body);
      expect(second.statusCode).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.json().account_id).toBe(first.json().account_id);
      expect(second.headers.location).toBe(`/api/v1/users/${first.json().account_id}`);
      await db.delete(idempotency_key).where(eq(idempotency_key.key, `acc-key-${run}`));
    });

    it('answers 422 IDEMPOTENCY_KEY_REUSED when a key is reused with a different body', async () => {
      const key = `acc-key-reuse-${run}`;
      const caller = { ...(await asService(aggA)), 'idempotency-key': key };
      const first = await send('POST', '', caller, createBody());
      expect(first.statusCode).toBe(201);
      accountIds.push(first.json().account_id);
      const second = await send('POST', '', caller, createBody());
      expect(second.statusCode, second.body).toBe(422);
      expect(second.json().error).toBe('IDEMPOTENCY_KEY_REUSED');
      await db.delete(idempotency_key).where(eq(idempotency_key.key, key));
    });


    it('refuses an existing under-18 account to its onboarding org with 422 U18_NOT_ALLOWED', async () => {
      const minorId = randomUUID();
      await seedAccount(minorId, { accountType: 'participant', account: { age: 15, onboardedByOrgId: aggA } });
      accountIds.push(minorId);
      const res = await send('POST', '', await asService(aggA), {
        ...createBody({ email: `seed-${minorId}@signals.local` }),
        phone_number: undefined,
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error).toBe('U18_NOT_ALLOWED');
    });

    it('answers concurrent creates for one new contact with one account, never a conflict', async () => {
      const body = createBody();
      const caller = await asService(aggA);
      const results = await Promise.all([0, 1, 2, 3].map(() => send('POST', '', caller, body)));
      const statuses = results.map((r) => r.statusCode).sort((a, b) => a - b);
      const ids = new Set(results.map((r) => r.json().account_id));
      ids.forEach((id) => accountIds.push(id));
      expect(statuses, results.map((r) => r.body).join('\n')).toEqual([200, 200, 200, 201]);
      expect(ids.size).toBe(1);
    });

    it('answers 409 IDENTITY_CONFLICT when the contact belongs to another identity', async () => {
      vi.mocked(createParticipantKeycloakIdentity).mockResolvedValueOnce({
        ok: false,
        code: 'IDENTITY_CONFLICT',
        message: 'taken',
      });
      const phone = newPhone();
      const res = await send('POST', '', await asService(aggA), createBody({ phone_number: phone }));
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('IDENTITY_CONFLICT');
      expect(await findAccountByPhone(phone)).toBeNull();
    });

    it('answers 409 IDENTITY_MISMATCH when the email and phone belong to two different accounts, and writes nothing', async () => {
      const email = `acc-mismatch-${run}@example.org`;
      const { id: emailOwner } = await createAccountVia(await asService(aggA), { email, age: 30 });
      await seedItem(emailOwner, aggA);
      const { id: phoneOwner, body: phoneBody } = await createAccountVia(await asService(aggA));

      const res = await send(
        'POST',
        '',
        await asService(aggA),
        createBody({ email, phone_number: phoneBody.phone_number, age: 41 }),
      );

      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error).toBe('IDENTITY_MISMATCH');
      expect((await findAccountById(emailOwner))?.age).toBe(30);
      expect((await findAccountById(phoneOwner))?.age ?? null).toBeNull();
    });

    it('lets a narrowed QR client create an account for its aggregator', async () => {
      const { id } = await createAccountVia(await asNarrowed());
      const row = await findAccountById(id);
      expect(row?.onboardedByOrgId).toBe(narrowedOrg);
    });

    it('checks a forwarded coordinator against profiles.onboard and refuses on deny', async () => {
      opaResult = { allow: false, reasons: ['no role'], mode: 'enforce' };
      opaInputs = [];
      const phone = newPhone();
      const res = await send('POST', '', await asCoordinator(aggA), createBody({ phone_number: phone }));
      opaResult = { allow: true, reasons: [], mode: 'enforce' };
      expect(res.statusCode).toBe(403);
      expect(res.json().code ?? res.json().error).toMatch(/CAPABILITY_NOT_HELD/i);
      expect(opaInputs).toContainEqual({ input: { roles: ['coordinator'], capability: 'profiles.onboard' } });
      expect(await findAccountByPhone(phone)).toBeNull();
    });

    it('lets a forwarded coordinator holding profiles.onboard create for its org', async () => {
      const { id } = await createAccountVia(await asCoordinator(aggA));
      expect((await findAccountById(id))?.onboardedByOrgId).toBe(aggA);
    });

    it('refuses a signed-in owner: accounts are created by orgs', async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant' });
      accountIds.push(ownerId);
      const res = await send('POST', '', await ownerSession(ownerId), createBody());
      expect(res.statusCode).toBe(403);
      expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
      expect(res.json()).toMatchObject({ status: 403, error: 'ORG_CALLER_REQUIRED' });
    });

    it('refuses an under-18 account with 422 U18_NOT_ALLOWED and writes nothing', async () => {
      const phone = newPhone();
      const res = await send('POST', '', await asService(aggA), createBody({ phone_number: phone, age: 15 }));
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: 'U18_NOT_ALLOWED', code: 'u18_not_allowed' });
      expect(await findAccountByPhone(phone)).toBeNull();
    });

    it('needs a phone for a new account and checks the number', async () => {
      const noPhone = await send('POST', '', await asService(aggA), {
        ...createBody({ email: `acc-${run}-${randomInt(1e6)}@example.org` }),
        phone_number: undefined,
      });
      expect(noPhone.statusCode).toBe(422);
      expect(noPhone.json().error).toBe('PHONE_REQUIRED_FOR_NEW_ACCOUNT');

      const bad = await send('POST', '', await asService(aggA), createBody({ phone_number: '+91123' }));
      expect(bad.statusCode).toBe(422);
      expect(bad.json().error).toBe('INVALID_PHONE');

      const none = await send('POST', '', await asService(aggA), { ...createBody(), phone_number: undefined });
      expect(none.statusCode).toBe(422);
      expect(none.json().error).toBe('MISSING_IDENTIFIER');
    });

    it("refuses age or consent on another org's account, and finds it without them", async () => {
      const { id, body } = await createAccountVia(await asService(aggA));
      await seedItem(id, aggA);

      const withAge = await send('POST', '', await asService(aggB), { ...body, age: 40 });
      expect(withAge.statusCode).toBe(403);
      expect(withAge.json().error).toBe('ACCOUNT_NOT_OWNED_BY_ORG');
      expect((await findAccountById(id))?.age).toBeNull();

      const found = await send('POST', '', await asService(aggB), body);
      expect(found.statusCode).toBe(200);
      // aggA's profile is not in aggB's custody.
      expect(found.json()).toMatchObject({ account_id: id, created: false, held_items: [] });
    });

    it('writes age on an account the caller onboarded', async () => {
      const { id, body } = await createAccountVia(await asService(aggA));
      const res = await send('POST', '', await asService(aggA), { ...body, age: 41 });
      expect(res.statusCode).toBe(200);
      expect((await findAccountById(id))?.age).toBe(41);
    });
  });

  describe('POST /users/search (A2)', () => {
    it('returns the account with only the profiles in the caller custody, ids and status only', async () => {
      const { id, body } = await createAccountVia(await asService(aggA));
      const itemA = await seedItem(id, aggA);
      await seedItem(id, aggB);

      const res = await send('POST', '/search', await asService(aggA), { phone_number: body.phone_number });
      expect(res.statusCode, res.body).toBe(200);
      const data = res.json().data;
      expect(data).toHaveLength(1);
      expect(data[0].account_id).toBe(id);
      expect(data[0].held_items).toEqual([
        {
          item_id: itemA,
          item_network: network,
          item_domain: domain,
          item_type: 'profile_1.0',
          lifecycle_status: 'draft',
          verification_status: 'pending',
        },
      ]);
      expect(res.body).not.toContain('secret-blob');
      expect(res.body).not.toContain('Asha');
    });

    it('lets a narrowed QR client search', async () => {
      const { id, body } = await createAccountVia(await asNarrowed());
      const res = await send('POST', '/search', await asNarrowed(), { phone_number: body.phone_number });
      expect(res.statusCode).toBe(200);
      expect(res.json().data[0].account_id).toBe(id);
    });

    it('returns an empty list for an unknown contact', async () => {
      const res = await send('POST', '/search', await asService(aggA), { phone_number: newPhone() });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ data: [] });
    });

    it('needs exactly one identifier', async () => {
      const both = await send('POST', '/search', await asService(aggA), {
        phone_number: newPhone(),
        email: 'x@example.org',
      });
      expect(both.statusCode).toBe(400);
      expect(both.json().error).toBe('ONE_IDENTIFIER_REQUIRED');
      const none = await send('POST', '/search', await asService(aggA), {});
      expect(none.statusCode).toBe(400);
      expect(none.json().error).toBe('ONE_IDENTIFIER_REQUIRED');
    });

    it('refuses a signed-in owner', async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant' });
      accountIds.push(ownerId);
      const res = await send('POST', '/search', await ownerSession(ownerId), { phone_number: newPhone() });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('ORG_CALLER_REQUIRED');
    });
  });

  describe('GET /users/{user_id} (A3)', () => {
    it("lets the owner read their own account, with every profile, and nobody else's", async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant' });
      accountIds.push(ownerId);
      const itemId = await seedItem(ownerId, aggA);
      const session = await ownerSession(ownerId);

      const own = await send('GET', `/${ownerId}`, session);
      expect(own.statusCode, own.body).toBe(200);
      expect(own.headers.etag).toBe('"1"');
      expect(own.json()).toMatchObject({ account_id: ownerId, contact_verified: true });
      expect(own.json().held_items.map((i: { item_id: string }) => i.item_id)).toEqual([itemId]);

      const { id: otherId } = await createAccountVia(await asService(aggA));
      const other = await send('GET', `/${otherId}`, session);
      expect(other.statusCode).toBe(404);
      expect(other.json().error).toBe('ACCOUNT_NOT_FOUND');
    });

    it('shows an org the accounts it onboarded or holds a profile of, else 404', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      expect((await send('GET', `/${id}`, await asService(aggA))).statusCode).toBe(200);
      expect((await send('GET', `/${id}`, await asService(aggB))).statusCode).toBe(404);
      await seedItem(id, aggB);
      const held = await send('GET', `/${id}`, await asService(aggB));
      expect(held.statusCode).toBe(200);
      expect(held.json().held_items).toHaveLength(1);
    });

    it('shows a colleague of its coordinator the account but not its profile; the org owner sees both', async () => {
      const { id } = await createAccountVia(await asCoordinator(aggA));
      const itemId = await seedItem(id, aggA);
      const colleague = await asCoordinator(aggA, randomUUID());
      const seen = await send('GET', `/${id}`, colleague);
      expect(seen.statusCode, seen.body).toBe(200);
      expect(seen.json().held_items).toEqual([]);
      const owner = await send('GET', `/${id}`, await asOrgOwner(aggA));
      expect(owner.statusCode, owner.body).toBe(200);
      expect(owner.json().held_items.map((i: { item_id: string }) => i.item_id)).toEqual([itemId]);
    });

    it('answers 404 for an id that names no account', async () => {
      const res = await send('GET', `/${randomUUID()}`, await asService(aggA));
      expect(res.statusCode).toBe(404);
    });
  });

  describe('org-tree reach and minors (A1/A2/A3)', () => {
    it('shows a parent org the profiles its child org holds, and the account', async () => {
      const parent = await seedOrg(`acc-p-${run}`, 'aggregator');
      const child = await seedOrg(`acc-c-${run}`, 'aggregator', parent);
      const { id, body } = await createAccountVia(await asService(aggA));
      const itemC = await seedItem(id, child);

      const search = await send('POST', '/search', await asOrgOwner(parent), { phone_number: body.phone_number });
      expect(search.statusCode, search.body).toBe(200);
      expect(search.json().data[0].held_items.map((i: { item_id: string }) => i.item_id)).toEqual([itemC]);

      const read = await send('GET', `/${id}`, await asOrgOwner(parent));
      expect(read.statusCode, read.body).toBe(200);
      // The child does not reach its parent's or a sibling's profiles.
      expect((await send('GET', `/${id}`, await asService(aggB))).statusCode).toBe(404);
    });

    it('answers 503 when the org tree cannot answer', async () => {
      const { id, body } = await createAccountVia(await asService(aggA));
      await seedItem(id, aggA);
      orgTreeDown = true;
      try {
        const search = await send('POST', '/search', await asOrgOwner(aggB), { phone_number: body.phone_number });
        expect(search.statusCode).toBe(503);
        expect(search.json().error).toBe('PERMISSIONS_UNAVAILABLE');
        expect((await send('GET', `/${id}`, await asOrgOwner(aggB))).statusCode).toBe(503);
      } finally {
        orgTreeDown = false;
      }
    });

    it("never shows an org a minor's profile on the guardian's account; the guardian sees it", async () => {
      const guardianId = randomUUID();
      await seedAccount(guardianId, { accountType: 'participant', account: { age: 40, onboardedByOrgId: aggA } });
      accountIds.push(guardianId);
      const adultItem = await seedItem(guardianId, aggA);
      const minorItem = await seedItem(guardianId, aggA, new Date().getUTCFullYear() - 10);
      const email = `seed-${guardianId}@signals.local`;
      const ids = (res: { json: () => { held_items: Array<{ item_id: string }> } }) =>
        res.json().held_items.map((i) => i.item_id);

      const found = await send('POST', '', await asService(aggA), {
        ...createBody({ email }),
        phone_number: undefined,
      });
      expect(found.statusCode, found.body).toBe(200);
      expect(ids(found)).toEqual([adultItem]);

      const search = await send('POST', '/search', await asService(aggA), { email });
      expect(search.json().data[0].held_items.map((i: { item_id: string }) => i.item_id)).toEqual([adultItem]);

      const orgRead = await send('GET', `/${guardianId}`, await asService(aggA));
      expect(ids(orgRead)).toEqual([adultItem]);

      const nsRead = await send('GET', `/${guardianId}`, await asService(serviceOrg));
      expect(ids(nsRead)).toEqual([adultItem]);

      const ownRead = await send('GET', `/${guardianId}`, await ownerSession(guardianId));
      expect(ownRead.statusCode, ownRead.body).toBe(200);
      expect(new Set(ids(ownRead))).toEqual(new Set([adultItem, minorItem]));
    });

    it('does not show an org the guardian account through a minor profile alone', async () => {
      const guardianId = randomUUID();
      await seedAccount(guardianId, { accountType: 'participant', account: { age: 40, onboardedByOrgId: aggA } });
      accountIds.push(guardianId);
      await seedItem(guardianId, aggB, new Date().getUTCFullYear() - 10);
      expect((await send('GET', `/${guardianId}`, await asService(aggB))).statusCode).toBe(404);
    });
  });

  describe('PATCH /users/{user_id} (A4)', () => {
    it('requires If-Match, refuses a stale one, and bumps the ETag', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      const caller = await asService(aggA);

      const missing = await send('PATCH', `/${id}`, caller, { age: 33 });
      expect(missing.statusCode).toBe(428);
      expect(missing.json().error).toBe('PRECONDITION_REQUIRED');

      const stale = await send('PATCH', `/${id}`, { ...caller, 'if-match': '"99"' }, { age: 33 });
      expect(stale.statusCode).toBe(412);
      expect(stale.json().error).toBe('PRECONDITION_FAILED');
      expect((await findAccountById(id))?.age).toBeNull();

      const etag = (await send('GET', `/${id}`, caller)).headers.etag;
      const ok = await send('PATCH', `/${id}`, { ...caller, 'if-match': String(etag) }, { age: 33 });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.headers.etag).not.toBe(etag);
      expect(ok.json().account_id).toBe(id);
      expect((await findAccountById(id))?.age).toBe(33);
    });

    it('answers 503 before writing when the org tree cannot answer', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      await seedItem(id, aggB);
      orgTreeDown = true;
      try {
        const res = await send('PATCH', `/${id}`, { ...(await asOrgOwner(aggA)), 'if-match': '"1"' }, { age: 36 });
        expect(res.statusCode).toBe(503);
        expect(res.json().error).toBe('PERMISSIONS_UNAVAILABLE');
      } finally {
        orgTreeDown = false;
      }
      const row = await findAccountById(id);
      expect(row?.version).toBe(1);
      expect(row?.age).toBeNull();
    });

    it('compares If-Match strongly and accepts *', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      const caller = await asService(aggA);
      const weak = await send('PATCH', `/${id}`, { ...caller, 'if-match': 'W/"1"' }, { age: 35 });
      expect(weak.statusCode).toBe(412);
      const any = await send('PATCH', `/${id}`, { ...caller, 'if-match': '*' }, { age: 35 });
      expect(any.statusCode, any.body).toBe(200);
      expect(any.headers.etag).toBe('"2"');
      expect((await findAccountById(id))?.age).toBe(35);
    });

    it('accepts application/merge-patch+json', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      const caller = await asService(aggA);
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/users/${id}`,
        headers: { ...caller, 'if-match': '"1"', 'content-type': 'application/merge-patch+json' },
        payload: JSON.stringify({ age: 34 }),
      });
      expect(res.statusCode, res.body).toBe(200);
      expect((await findAccountById(id))?.age).toBe(34);
    });

    it('lets only the onboarding org update the account', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      // Not visible to aggB at all: 404.
      const hidden = await send('PATCH', `/${id}`, { ...(await asService(aggB)), 'if-match': '"1"' }, { age: 50 });
      expect(hidden.statusCode).toBe(404);
      // Visible through a held profile, but not aggB's account to change.
      await seedItem(id, aggB);
      const res = await send('PATCH', `/${id}`, { ...(await asService(aggB)), 'if-match': '"1"' }, { age: 50 });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('ACCOUNT_NOT_OWNED_BY_ORG');
      expect((await findAccountById(id))?.age).toBeNull();
    });

    it('refuses an under-18 age', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      const res = await send('PATCH', `/${id}`, { ...(await asService(aggA)), 'if-match': '"1"' }, { age: 12 });
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe('U18_NOT_ALLOWED');
      // An org's declaration is not stored.
      expect((await findAccountById(id))?.age).toBeNull();
    });

    it.skipIf(apiConfig.minor_sessions_enabled)(
      "stores the owner's own under-18 age and ends the session, as POST /consent/u18/dob did",
      async () => {
        const ownerId = randomUUID();
        await seedAccount(ownerId, { accountType: 'participant' });
        accountIds.push(ownerId);
        const session = await ownerSession(ownerId);
        const res = await send('PATCH', `/${ownerId}`, { ...session, 'if-match': '"1"' }, { age: 15 });
        expect(res.statusCode, res.body).toBe(422);
        expect(res.json()).toMatchObject({ error: 'U18_NOT_ALLOWED', code: 'u18_not_allowed' });
        expect((await findAccountById(ownerId))?.age).toBe(15);
        expect(String(res.headers['set-cookie'])).toMatch(/sid=;/);
        // A reload cannot put the minor back in: the session is gone.
        expect((await send('GET', `/${ownerId}`, session)).statusCode).toBe(401);
      },
    );

    // With minor sessions on, the session stays so the app can send the person to minor sign-up.
    it.runIf(apiConfig.minor_sessions_enabled)("stores the owner's own under-18 age and keeps the session", async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant' });
      accountIds.push(ownerId);
      const session = await ownerSession(ownerId);
      const res = await send('PATCH', `/${ownerId}`, { ...session, 'if-match': '"1"' }, { age: 15 });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json()).toMatchObject({ error: 'U18_NOT_ALLOWED', code: 'u18_not_allowed' });
      expect((await findAccountById(ownerId))?.age).toBe(15);
      expect(String(res.headers['set-cookie'])).not.toMatch(/sid=;/);
    });

    it("never turns an owner's recorded adult age into a minor's", async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant', account: { age: 30 } });
      accountIds.push(ownerId);
      const res = await send('PATCH', `/${ownerId}`, { ...(await ownerSession(ownerId)), 'if-match': '"1"' }, { age: 15 });
      expect(res.statusCode).toBe(422);
      expect((await findAccountById(ownerId))?.age).toBe(30);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('lets the owner update their own account', async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant' });
      accountIds.push(ownerId);
      const res = await send('PATCH', `/${ownerId}`, { ...(await ownerSession(ownerId)), 'if-match': '"1"' }, { age: 25 });
      expect(res.statusCode, res.body).toBe(200);
      expect((await findAccountById(ownerId))?.age).toBe(25);
    });

    it('lets the owner declare a served domain, adds it once and tags the account', async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant' });
      accountIds.push(ownerId);
      const session = await ownerSession(ownerId);
      const first = await send('PATCH', `/${ownerId}`, { ...session, 'if-match': '*' }, { domains: [domain] });
      expect(first.statusCode, first.body).toBe(200);
      const again = await send('PATCH', `/${ownerId}`, { ...session, 'if-match': '*' }, { domains: [domain] });
      expect(again.statusCode, again.body).toBe(200);
      expect((await findAccountById(ownerId))?.domains).toEqual([domain]);
      const read = await send('GET', `/${ownerId}`, session);
      expect(read.json().domains).toEqual([domain]);
      expect(read.headers.etag).toBe(again.headers.etag);
    });

    it('refuses a domain this instance does not serve', async () => {
      const ownerId = randomUUID();
      await seedAccount(ownerId, { accountType: 'participant' });
      accountIds.push(ownerId);
      const res = await send('PATCH', `/${ownerId}`, { ...(await ownerSession(ownerId)), 'if-match': '*' }, { domains: ['not-served'] });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('UNSERVED_DOMAIN');
      expect((await findAccountById(ownerId))?.domains ?? []).toEqual([]);
    });

    it("refuses an org declaring the account's domains", async () => {
      const { id } = await createAccountVia(await asService(aggA));
      const before = (await findAccountById(id))?.domains;
      const res = await send('PATCH', `/${id}`, { ...(await asService(aggA)), 'if-match': '*' }, { domains: [domain] });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('DOMAINS_OWNER_ONLY');
      expect((await findAccountById(id))?.domains).toEqual(before);
    });

    it('refuses a body with neither age nor domains', async () => {
      const { id } = await createAccountVia(await asService(aggA));
      const res = await send('PATCH', `/${id}`, { ...(await asService(aggA)), 'if-match': '*' }, {});
      expect(res.statusCode).toBe(400);
    });
  });

  describe('/accounts (deprecated name of /users)', () => {
    it('answers as /users does, with Deprecation and Sunset', async () => {
      const caller = await asService(aggA);
      const created = await app.inject({ method: 'POST', url: '/api/v1/accounts', headers: caller, payload: createBody() });
      expect(created.statusCode, created.body).toBe(201);
      const id: string = created.json().account_id;
      accountIds.push(id);
      expect(created.headers.location).toBe(`/api/v1/accounts/${id}`);
      expect(created.headers.deprecation).toMatch(/^@\d+$/);
      expect(created.headers.sunset).toBeDefined();

      const legacy = await app.inject({ method: 'GET', url: `/api/v1/accounts/${id}`, headers: caller });
      const current = await send('GET', `/${id}`, caller);
      expect(legacy.statusCode).toBe(200);
      // The older name keeps its response as it was, without `domains`.
      const { domains, ...rest } = current.json();
      expect(domains).toEqual([domain]);
      expect(legacy.json()).toEqual(rest);
      expect(legacy.headers.link).toContain('/api/v1/users');
      expect(current.headers.deprecation).toBeUndefined();
    });
  });
});

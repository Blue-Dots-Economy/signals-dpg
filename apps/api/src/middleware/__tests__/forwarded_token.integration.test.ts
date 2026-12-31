/**
 * #1054 — a coordinator's token forwarded by aggregator-dpg runs as the paired
 * service account and acts for the one org its grant names. Real Postgres,
 * real token verification against a loopback JWKS, real auth + acting-org
 * preHandlers, and the real /admin and /item route groups. #1052 — its roles
 * are checked against a loopback fake OPA. #1060 — owner routes and a
 * narrowed service client.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/middleware/__tests__/forwarded_token.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const SERVICE_CLIENT = `agg-dpg-fwd-${run}`;
const PORTAL_CLIENT = `agg-portal-${run}`;
const NARROWED_CLIENT = `qr-form-${run}`;
const KID = 'forwarded-test-key';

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

// Fake OPA sidecar: answers every query with `opaResult` and records the input.
let opaResult: unknown = { allow: true, reasons: [], mode: 'enforce' };
let opaInputs: unknown[] = [];
const opaServer: Server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk: Buffer) => {
    body += chunk.toString();
  });
  req.on('end', () => {
    opaInputs.push({ path: req.url, body: JSON.parse(body) });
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
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount } = await import('@/services/accounts/account_store');
const { auth_middleware } = await import('@api/plugins/auth/auth_middleware');
const { acting_org_preHandler } = await import('../acting_org');
const { acting_org_preHandler_optional } = await import('../acting_org_optional');
const { resolveServicePrincipal } = await import('@/utils/service_principal');
const { keycloakConfig } = await import('@/config');
type RouteAccess = import('@/plugins/route_access').RouteAccess;
const { admin_routes } = await import('@/routes/v1/admin/admin_routes');
const { user_domains } = await import('@/routes/v1/user/user_domains');

const orgIds: string[] = [];
const accountIds: string[] = [];
let serviceUserId = '';
let coordinatorOrg = '';
let serviceOrgId = '';
let narrowedOrg = '';
let otherOrg = '';
let networkOrg = '';
let app: FastifyInstance;

const seedOrg = async (slug: string, type: string) => {
  const id = randomUUID();
  // An aggregator org has no row here: aggregator-dpg owns it.
  if (type !== 'network_service') return id;
  await db.insert(organization).values({ id, name: slug, slug, createdAt: new Date(), type });
  orgIds.push(id);
  return id;
};

const mint = (claims: Record<string, unknown>, aud: string[]) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer(keycloakConfig.issuer)
    .setSubject(`kc-${run}`)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

const coordinatorToken = (grant: unknown, aud = ['aggregator-api', 'signals-ui', 'account', 'signals-api']) =>
  mint(
    {
      azp: PORTAL_CLIENT,
      user_id: `usr-coord-${run}`,
      signals_acting_orgs: grant,
      roles: ['coordinator', `acting:${run}:org_admin`],
    },
    aud
  );

const serviceToken = (client: string) => mint({ azp: client }, ['account']);

const call = async (token: string, header?: string, url = '/probe') =>
  app.inject({
    method: 'GET',
    url,
    headers: { authorization: `Bearer ${token}`, ...(header ? { 'x-acting-org-id': header } : {}) },
  });

describeIf('forwarded coordinator token (integration, #1054)', () => {
  beforeAll(async () => {
    serviceUserId = randomUUID();
    await seedAccount(serviceUserId, { accountType: 'service' });
    accountIds.push(serviceUserId);
    const serviceOrg = await seedOrg(SERVICE_CLIENT, 'network_service');
    serviceOrgId = serviceOrg;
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
    // The QR form's token acts only for an aggregator org.
    narrowedOrg = await seedOrg(`qr-${run}`, 'aggregator');
    const narrowedServiceOrg = await seedOrg(NARROWED_CLIENT, 'network_service');
    await db.insert(member).values({
      id: `mem_${randomUUID()}`,
      organizationId: narrowedServiceOrg,
      userId: narrowedUserId,
      role: 'service',
      createdAt: new Date(),
    });
    coordinatorOrg = await seedOrg(`bbmp-${run}`, 'aggregator');
    otherOrg = await seedOrg(`other-${run}`, 'aggregator');
    networkOrg = await seedOrg(`ns-${run}`, 'network_service');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(admin_routes, { prefix: '/api/v1/admin' });
    await app.register(user_domains, { prefix: '/api/v1/user' });
    app.get(
      '/probe',
      {
        config: { rbac: { capability: 'profiles.view' } },
        preHandler: [auth_middleware, acting_org_preHandler],
      },
      async (request) => ({
      user_id: request.user?.id,
      service_client_id: request.service_client_id,
      forwarded_user: request.forwarded_user,
      acting_org_id: request.acting_org?.org_id,
      principal: await resolveServicePrincipal(request),
      })
    );
    const probeRoute = (url: string, rbac: RouteAccess) =>
      app.get(
        url,
        { config: { rbac }, preHandler: [auth_middleware, acting_org_preHandler_optional] },
        async (request) => ({ user_id: request.user?.id, acting_org: request.acting_org ?? null })
      );
    probeRoute('/probe-owner', { owner: true, capability: 'profiles.view' });
    probeRoute('/probe-owner-narrowed', {
      owner: true,
      capability: 'profiles.view',
      narrowed_service: true,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    if (opaServer.listening) await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (orgIds.length > 0) {
      await db.delete(member).where(inArray(member.organizationId, orgIds));
      await db.delete(organization).where(inArray(organization.id, orgIds));
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
  });

  it('runs as the paired service account and acts for the token org with no header', async () => {
    const res = await call(await coordinatorToken(coordinatorOrg));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      user_id: serviceUserId,
      service_client_id: SERVICE_CLIENT,
      forwarded_user: {
        sub: `kc-${run}`,
        user_id: `usr-coord-${run}`,
        azp: PORTAL_CLIENT,
        roles: ['coordinator'],
      },
      acting_org_id: coordinatorOrg,
      principal: null,
    });
  });

  it('takes a one-element array grant the same way', async () => {
    const res = await call(await coordinatorToken([coordinatorOrg]), coordinatorOrg);
    expect(res.json().acting_org_id).toBe(coordinatorOrg);
  });

  it('refuses a header naming another org, even under ACTING_ORG_SOURCE=header', async () => {
    const res = await call(await coordinatorToken(coordinatorOrg), otherOrg);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('ACTING_ORG_NOT_GRANTED');
  });

  it('refuses a wildcard or two-org grant in the auth layer', async () => {
    for (const grant of [['*'], [coordinatorOrg, otherOrg]]) {
      const res = await call(await coordinatorToken(grant), coordinatorOrg);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('ACTING_ORG_CLAIM_MISSING');
    }
  });

  it('refuses the token without the signals-api audience (the spike shape)', async () => {
    const res = await call(
      await coordinatorToken(coordinatorOrg, ['aggregator-api', 'signals-ui', 'account'])
    );
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('FORWARDED_TOKEN_REJECTED');
  });

  const adminLookup = async (token: string) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(`nobody-${run}@example.org`)}`,
      headers: { authorization: `Bearer ${token}` },
    });

  it('reaches a real /admin route, acting for the token org', async () => {
    const res = await adminLookup(await coordinatorToken(coordinatorOrg));
    expect(res.statusCode).toBe(200);
    expect(res.json().user_id).toBeNull();
  });

  it('refuses a network_service org on a real /admin route', async () => {
    const res = await adminLookup(await coordinatorToken(networkOrg));
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
  });

  it('refuses a real signed_in route', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/user/domains',
      headers: { authorization: `Bearer ${await coordinatorToken(coordinatorOrg)}` },
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().code).toBe('FORWARDED_ROUTE_NOT_ALLOWED');
  });

  describe('owner routes and narrowed service clients (#1060)', () => {
    it('checks a forwarded coordinator on an owner route through OPA', async () => {
      opaResult = { allow: true, reasons: [], mode: 'enforce' };
      opaInputs = [];
      const res = await call(await coordinatorToken(coordinatorOrg), undefined, '/probe-owner');
      expect(res.statusCode).toBe(200);
      expect(opaInputs).toEqual([
        {
          path: '/v1/data/signals/decision',
          body: { input: { roles: ['coordinator'], capability: 'profiles.view' } },
        },
      ]);
    });

    it('refuses a forwarded coordinator on an owner route OPA denies', async () => {
      opaResult = { allow: false, reasons: [], mode: 'enforce' };
      const res = await call(await coordinatorToken(coordinatorOrg), undefined, '/probe-owner');
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('CAPABILITY_NOT_HELD');
      opaResult = { allow: true, reasons: [], mode: 'enforce' };
    });

    it('lets a plain service token through an owner route without OPA', async () => {
      opaInputs = [];
      const res = await call(await serviceToken(SERVICE_CLIENT), undefined, '/probe-owner');
      expect(res.statusCode).toBe(200);
      expect(res.json().user_id).toBe(serviceUserId);
      expect(opaInputs).toEqual([]);
    });

    it('refuses a narrowed service client on a route not marked for it', async () => {
      const res = await call(await serviceToken(NARROWED_CLIENT), undefined, '/probe-owner');
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('SERVICE_ROUTE_NOT_ALLOWED');
    });

    it('lets a narrowed service client acting for an aggregator through a narrowed_service route', async () => {
      opaInputs = [];
      const res = await call(await serviceToken(NARROWED_CLIENT), narrowedOrg, '/probe-owner-narrowed');
      expect(res.statusCode).toBe(200);
      expect(res.json().acting_org.org_type).toBe('aggregator');
      expect(opaInputs).toEqual([]);
    });

    it('refuses a narrowed service client acting for a network_service org', async () => {
      const res = await call(await serviceToken(NARROWED_CLIENT), serviceOrgId, '/probe-owner-narrowed');
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
    });

    it('refuses a narrowed service client acting for no org', async () => {
      const res = await call(await serviceToken(NARROWED_CLIENT), undefined, '/probe-owner-narrowed');
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('MISSING_ACTING_ORG');
    });
  });

  it('checks an owner working as their own coordinator account with that account only (#1307)', async () => {
    const own = randomUUID();
    const token = await mint(
      {
        azp: PORTAL_CLIENT,
        signals_acting_orgs: coordinatorOrg,
        roles: ['org_admin', `acting:${own}:coordinator`],
      },
      ['signals-api']
    );
    const as = (account: string) =>
      app.inject({
        method: 'GET',
        url: '/probe',
        headers: { authorization: `Bearer ${token}`, 'x-acting-coordinator-id': account },
      });
    opaInputs = [];

    const res = await as(own);
    expect(res.statusCode).toBe(200);
    expect(res.json().forwarded_user).toMatchObject({ user_id: own, roles: ['coordinator'] });
    expect(opaInputs).toMatchObject([
      { body: { input: { roles: ['coordinator'], capability: 'profiles.view' } } },
    ]);

    const refused = await as(randomUUID());
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('ACTING_COORDINATOR_NOT_GRANTED');
  });

  describe('permission check through OPA (#1052)', () => {
    it('asks OPA with the plain roles and the route capability, and continues on allow', async () => {
      opaResult = { allow: true, reasons: [], mode: 'enforce' };
      opaInputs = [];
      const res = await adminLookup(await coordinatorToken(coordinatorOrg));
      expect(res.statusCode).toBe(200);
      expect(opaInputs).toEqual([
        {
          path: '/v1/data/signals/decision',
          body: { input: { roles: ['coordinator'], capability: 'profiles.view' } },
        },
      ]);
    });

    it('refuses an enforced deny with CAPABILITY_NOT_HELD', async () => {
      opaResult = { allow: false, reasons: ['coordinator lacks profiles.view'], mode: 'enforce' };
      const res = await adminLookup(await coordinatorToken(coordinatorOrg));
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('CAPABILITY_NOT_HELD');
    });

    it('lets a deny through in log mode', async () => {
      opaResult = { allow: false, reasons: [], mode: 'log' };
      const res = await adminLookup(await coordinatorToken(coordinatorOrg));
      expect(res.statusCode).toBe(200);
    });

    it('fails closed with PERMISSIONS_UNAVAILABLE when OPA is down', async () => {
      await new Promise<void>((resolve) => opaServer.close(() => resolve()));
      const res = await adminLookup(await coordinatorToken(coordinatorOrg));
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe('PERMISSIONS_UNAVAILABLE');
    });
  });
});

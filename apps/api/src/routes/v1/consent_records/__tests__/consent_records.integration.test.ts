/**
 * #1061 — `POST /api/v1/consent-records` (C1) against real Postgres and Redis,
 * real token verification against a loopback JWKS, a loopback fake OPA, and a
 * real browser session for the owner.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import type { DbOrTx } from '@/services/db_types';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const SERVICE_CLIENT = `cr-svc-${run}`;
const PORTAL_CLIENT = `cr-portal-${run}`;
const NARROWED_CLIENT = `cr-qr-${run}`;
const KID = 'consent-records-test-key';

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
const { consent_record } = await import('@api/db/postgres/schema');
const { items, ensureItemPartition } = await import('@dpg/database');
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount } = await import('@/services/accounts/account_store');
const { createSession } = await import('@/services/auth/browser_session');
const { keycloakConfig, apiConfig, getCurrentApiBaseUrl } = await import('@/config');
const { generateMinimalItemState, resolveBindings } = await import('../../__tests__/integration_helpers');
const { createConsentRecord } = await import('@/services/consent/create_consent_record');
const { changeItemLifecycle } = await import('@/services/items/change_lifecycle');
const { isolateSchemaCache } = await import('@/routes/v1/__tests__/isolated_schema_cache');
const { default: consent_records_routes } = await import('../consent_records_routes');
const { default: accounts_routes } = await import('../../accounts/accounts_routes');
const { default: items_routes } = await import('../../item/items_routes');
const { default: legacy_item_routes } = await import('../../item/legacy_item_routes');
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

const schemaCache = isolateSchemaCache('consent-records');

const send = (method: 'GET' | 'POST' | 'PATCH', url: string, headers: Caller, payload?: unknown, base = '/api/v1/consent-records') =>
  app.inject({
    method,
    url: `${base}${url}`,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

/** A participant account, onboarded by `org` when given. */
const seedParticipant = async (opts: { org?: string; age?: number } = {}) => {
  const id = randomUUID();
  await seedAccount(id, {
    accountType: 'participant',
    account: {
      ...(opts.org === undefined ? {} : { onboardedByOrgId: opts.org }),
      ...(opts.age === undefined ? {} : { age: opts.age }),
    },
  });
  accountIds.push(id);
  return id;
};

const seedItem = async (
  accountId: string,
  opts: { custodian?: string | null; lifecycle?: string; subjectBirthYear?: number } = {},
) => {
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
      item_private_state: '',
      created_by: accountId,
      custodian_org_id: opts.custodian ?? null,
    custodian_coordinator_id: opts.custodian ? COORDINATOR : null,
      lifecycle_status: opts.lifecycle ?? 'paused',
      ...(opts.subjectBirthYear === undefined ? {} : { subject_birth_year: opts.subjectBirthYear }),
    })
    .returning({ item_id: items.item_id });
  if (!row) throw new Error('item seed failed');
  return row.item_id;
};

/** A complete profile, so an unpause makes it live and not a draft. */
const seedCompleteItem = async (accountId: string, lifecycle: 'live' | 'paused', subjectBirthYear?: number) => {
  const itemId = await seedItem(accountId, { lifecycle, subjectBirthYear });
  const { primary } = await resolveBindings();
  await db
    .update(items)
    .set({
      item_type: primary.item_type,
      item_schema_url: `${getCurrentApiBaseUrl()}/api/v1/network/schema/${network}/${domain}/${encodeURIComponent(primary.item_type)}`,
      item_state: generateMinimalItemState(primary.schema),
    })
    .where(eq(items.item_id, itemId));
  return itemId;
};

const lifecycleOf = async (itemId: string) => {
  const [row] = await db.select({ s: items.lifecycle_status }).from(items).where(eq(items.item_id, itemId));
  return row?.s;
};

const changeLifecycle = (headers: Caller, itemId: string, action: string, extra: Caller = {}) =>
  send('POST', `/${itemId}/lifecycle`, { ...headers, ...extra }, { action }, '/api/v1/items');

const profileConsent = (itemId: string, extra: Record<string, unknown> = {}) => ({
  network,
  category: 'profile_creation',
  item_id: itemId,
  version: 1,
  ...extra,
});
const WITHDRAWN = { decision: 'withdrawn', version: undefined };

/** Resolves once a session waits for an advisory lock, or after a second. */
const lockWait = async () => {
  for (let i = 0; i < 50; i += 1) {
    const res = await db.execute(sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
    if (res.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const terms = (extra: Record<string, unknown> = {}) => ({ network, category: 'platform_terms', version: 1, ...extra });
const privacy = (extra: Record<string, unknown> = {}) => ({ network, category: 'privacy', version: 1, ...extra });

const rowsOf = (accountId: string) =>
  db.select().from(consent_record).where(eq(consent_record.userId, accountId));

describeIf('consent-records resource (integration, #1061)', () => {
  beforeAll(async () => {
    const first = apiConfig.served_domains[0];
    if (!first) throw new Error('SERVED_DOMAINS is empty');
    network = first.network;
    domain = first.domain;
    await schemaCache.warm();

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
    aggA = await seedOrg(`cr-a-${run}`, 'aggregator');
    aggB = await seedOrg(`cr-b-${run}`, 'aggregator');
    narrowedOrg = aggB;

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(consent_records_routes, { prefix: '/api/v1/consent-records' });
    await app.register(accounts_routes, { prefix: '/api/v1/users' });
    await app.register(items_routes, { prefix: '/api/v1/items' });
    await app.register(legacy_item_routes, { prefix: '/api/v1/item' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (accountIds.length > 0) {
      await db.delete(items).where(inArray(items.created_by, accountIds));
      // The push-built test database has no insert-only trigger, so cleanup can delete.
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
    }
    if (orgIds.length > 0) await db.delete(member).where(inArray(member.organizationId, orgIds));
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
    schemaCache.cleanup();
  });

  describe('owner (O)', () => {
    it('records terms for the signed-in account: 201, Location, server-set fields', async () => {
      const owner = await seedParticipant();
      const res = await send('POST', '', await ownerSession(owner), terms({ channel: 'bulk' }));
      expect(res.statusCode, res.body).toBe(201);
      const json = res.json();
      expect(res.headers.location).toBe(`/api/v1/consent-records/${json.consent_record_id}`);
      expect(json).toMatchObject({
        account_id: owner,
        category: 'platform_terms',
        decision: 'given',
        version: 1,
        variant: 'adult',
        given_by: 'self',
        actor: `account:${owner}`,
        on_behalf_org_id: null,
        channel: 'self',
      });
      const [row] = await rowsOf(owner);
      expect(row?.consentCategory).toBe('terms');
    });

    it('refuses a stale version with 409 and the current version', async () => {
      const owner = await seedParticipant();
      const res = await send('POST', '', await ownerSession(owner), terms({ version: 7 }));
      expect(res.statusCode, res.body).toBe(409);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.json()).toMatchObject({ code: 'consent_version_stale', current_version: 1 });
      expect(await rowsOf(owner)).toHaveLength(0);
    });

    it('refuses an unknown brand and network with 422', async () => {
      const owner = await seedParticipant();
      const headers = await ownerSession(owner);
      expect((await send('POST', '', headers, terms({ brand: 'nope' }))).json().code).toBe('unknown_brand');
      expect((await send('POST', '', headers, terms({ network: 'no_such_net' }))).json().code).toBe('unknown_network');
    });

    it("does not reach another person's account (404)", async () => {
      const owner = await seedParticipant();
      const other = await seedParticipant();
      const res = await send('POST', '', await ownerSession(owner), terms({ account_id: other }));
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('account_not_found');
    });

    it('records a batch in order: 200 with a result per entry', async () => {
      const owner = await seedParticipant();
      const res = await send('POST', '', await ownerSession(owner), [terms(), privacy(), terms({ version: 9 }), { bad: 1 }]);
      expect(res.statusCode, res.body).toBe(200);
      const json = res.json();
      expect(json.summary).toEqual({ total: 4, succeeded: 2, failed: 2 });
      expect(json.results[2]).toMatchObject({ status: 'error', code: 'consent_version_stale', current_version: 1 });
      expect(json.results[3]).toMatchObject({ status: 'error', code: 'validation_failed' });
      expect(await rowsOf(owner)).toHaveLength(2);
    });

    it('needs terms and privacy before profile consent (422)', async () => {
      const owner = await seedParticipant();
      const itemId = await seedItem(owner);
      const res = await send('POST', '', await ownerSession(owner), {
        network,
        category: 'profile_creation',
        item_id: itemId,
        version: 1,
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().code).toBe('consent_prerequisite_missing');
    });

    it('withdrawing profile consent pauses a live profile; account withdrawal keeps the version held', async () => {
      const owner = await seedParticipant();
      const headers = await ownerSession(owner);
      const itemId = await seedItem(owner, { lifecycle: 'live' });
      await send('POST', '', headers, [terms(), privacy()]);
      const given = await send('POST', '', headers, { network, category: 'profile_creation', item_id: itemId, version: 1 });
      expect(given.statusCode, given.body).toBe(201);

      const withdrawn = await send('POST', '', headers, {
        network,
        category: 'profile_creation',
        item_id: itemId,
        decision: 'withdrawn',
      });
      expect(withdrawn.statusCode, withdrawn.body).toBe(201);
      expect(withdrawn.json()).toMatchObject({ decision: 'withdrawn', version: 1 });
      const [item] = await db.select({ s: items.lifecycle_status }).from(items).where(eq(items.item_id, itemId));
      expect(item?.s).toBe('paused');

      const again = await send('POST', '', headers, {
        network,
        category: 'profile_creation',
        item_id: itemId,
        decision: 'withdrawn',
      });
      expect(again.statusCode).toBe(404);
      expect(again.json().code).toBe('consent_record_not_found');

      const terms_out = await send('POST', '', headers, terms({ decision: 'withdrawn', version: undefined }));
      expect(terms_out.statusCode, terms_out.body).toBe(201);
      expect(terms_out.json()).toMatchObject({ category: 'platform_terms', decision: 'withdrawn', version: 1 });
    });

    it('withdrawn terms stop writes with 422 consent_required until given again (§2g)', async () => {
      const owner = await seedParticipant();
      const headers = await ownerSession(owner);
      const itemId = await seedItem(owner);
      await send('POST', '', headers, [terms(), privacy()]);
      const patch = () =>
        app.inject({
          method: 'PATCH',
          url: `/api/v1/items/${itemId}`,
          headers: { ...headers, 'content-type': 'application/merge-patch+json', 'if-match': '*' },
          payload: JSON.stringify({ item_state: { name: 'Asha K' } }),
        });

      const out = await send('POST', '', headers, terms({ decision: 'withdrawn', version: undefined }));
      expect(out.statusCode, out.body).toBe(201);
      const refused = await patch();
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json().code).toBe('consent_required');

      const back = await send('POST', '', headers, terms());
      expect(back.statusCode, back.body).toBe(201);
      expect((await patch()).json().code).not.toBe('consent_required');
    });

    describe('unpause after a withdrawal (#1283)', () => {
      /** An owner with every consent given and a live, complete profile. */
      const consentedProfile = async (subjectBirthYear?: number) => {
        const owner = await seedParticipant({ age: 40 });
        const headers = await ownerSession(owner);
        const itemId = await seedCompleteItem(owner, 'live', subjectBirthYear);
        const given = await send('POST', '', headers, [terms(), privacy(), profileConsent(itemId)]);
        expect(given.json().summary, given.body).toMatchObject({ succeeded: 3 });
        return { owner, headers, itemId };
      };

      const expectRefused = (res: Awaited<ReturnType<typeof changeLifecycle>>, kind: string, message: RegExp) => {
        expect(res.statusCode, res.body).toBe(422);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.json()).toMatchObject({ code: 'consent_required', error: 'CONSENT_REQUIRED', errors: [{ code: kind }] });
        expect(res.json().message).toMatch(message);
      };

      it('withdrawn profile consent: refused until given again, with the same Idempotency-Key', async () => {
        const { headers, itemId } = await consentedProfile();
        await send('POST', '', headers, profileConsent(itemId, WITHDRAWN));
        expect(await lifecycleOf(itemId)).toBe('paused');

        const key = { 'idempotency-key': randomUUID() };
        expectRefused(await changeLifecycle(headers, itemId, 'unpause', key), 'profile_consent_withdrawn', /this profile/);
        expect(await lifecycleOf(itemId)).toBe('paused');

        // Giving it again leaves the profile paused; resuming is the owner's step.
        expect((await send('POST', '', headers, profileConsent(itemId))).statusCode).toBe(201);
        expect(await lifecycleOf(itemId)).toBe('paused');
        const resumed = await changeLifecycle(headers, itemId, 'unpause', key);
        expect(resumed.statusCode, resumed.body).toBe(200);
        expect(resumed.headers['idempotent-replayed']).toBeUndefined();
        expect(await lifecycleOf(itemId)).toBe('live');
      });

      it.each([
        ['terms', terms],
        ['privacy', privacy],
      ])('withdrawn %s: refused until given again', async (_name, record) => {
        const { headers, itemId } = await consentedProfile();
        await changeLifecycle(headers, itemId, 'pause');
        await send('POST', '', headers, record(WITHDRAWN));
        expectRefused(await changeLifecycle(headers, itemId, 'unpause'), 'account_consent_withdrawn', /terms or privacy/);
        expect(await lifecycleOf(itemId)).toBe('paused');

        await send('POST', '', headers, record());
        expect((await changeLifecycle(headers, itemId, 'unpause')).statusCode).toBe(200);
        expect(await lifecycleOf(itemId)).toBe('live');
      });

      it('the old POST /item/lifecycle: a bot pauses after a withdrawal, and unpauses once consent is given again', async () => {
        const { headers, itemId } = await consentedProfile();
        const bot = await asService(serviceOrg);
        const change = (action: string) => send('POST', '/lifecycle', bot, { item_id: itemId, action }, '/api/v1/item');
        const expectOldRefusal = (res: Awaited<ReturnType<typeof change>>, message: RegExp) => {
          expect(res.statusCode, res.body).toBe(422);
          expect(res.json()).toEqual({ error: 'CONSENT_REQUIRED', message: expect.stringMatching(message) });
        };

        await send('POST', '', headers, terms(WITHDRAWN));
        expect((await change('pause')).statusCode).toBe(200);
        expectOldRefusal(await change('unpause'), /terms or privacy/);
        await send('POST', '', headers, terms());
        await send('POST', '', headers, profileConsent(itemId, WITHDRAWN));
        expectOldRefusal(await change('unpause'), /this profile/);
        expect(await lifecycleOf(itemId)).toBe('paused');

        await send('POST', '', headers, profileConsent(itemId));
        const resumed = await change('unpause');
        expect(resumed.statusCode, resumed.body).toBe(200);
        expect(resumed.json()).toEqual({ item_id: itemId, lifecycle_status: 'live' });
      });

      it("a child's profile: the guardian's withdrawal counts, for the profile and for the account", async () => {
        const { headers, itemId } = await consentedProfile(new Date().getFullYear() - 12);
        await send('POST', '', headers, profileConsent(itemId, WITHDRAWN));
        const [row] = await db
          .select()
          .from(consent_record)
          .where(eq(consent_record.itemId, itemId))
          .orderBy(desc(consent_record.seq))
          .limit(1);
        expect(row).toMatchObject({ decision: 'withdrawn', givenBy: 'guardian' });
        expectRefused(await changeLifecycle(headers, itemId, 'unpause'), 'profile_consent_withdrawn', /this profile/);

        await send('POST', '', headers, profileConsent(itemId));
        await send('POST', '', headers, terms(WITHDRAWN));
        expectRefused(await changeLifecycle(headers, itemId, 'unpause'), 'account_consent_withdrawn', /terms or privacy/);
        await send('POST', '', headers, terms());
        expect((await changeLifecycle(headers, itemId, 'unpause')).statusCode).toBe(200);
        expect(await lifecycleOf(itemId)).toBe('live');
      });

      it('a paused profile with no consent record can still be unpaused', async () => {
        const owner = await seedParticipant({ age: 40 });
        const itemId = await seedCompleteItem(owner, 'paused');
        const res = await changeLifecycle(await ownerSession(owner), itemId, 'unpause');
        expect(res.statusCode, res.body).toBe(200);
        expect(await lifecycleOf(itemId)).toBe('live');
      });

      it('pause and retire stay allowed after a withdrawal', async () => {
        const { headers, itemId } = await consentedProfile();
        await send('POST', '', headers, terms(WITHDRAWN));
        expect((await changeLifecycle(headers, itemId, 'pause')).statusCode).toBe(200);
        await send('POST', '', headers, profileConsent(itemId, WITHDRAWN));
        expect((await changeLifecycle(headers, itemId, 'retire')).statusCode).toBe(200);
        expect(await lifecycleOf(itemId)).toBe('retired');
      });

      /** The two services as the routes call them, so a test can hold one's transaction open. */
      const withdraw = (owner: string, itemId: string, exec: DbOrTx = db) =>
        createConsentRecord(
          { network, category: 'profile_creation', item_id: itemId, decision: 'withdrawn' },
          { caller: { kind: 'owner', account_id: owner }, actor: `account:${owner}`, guardianApproved: false, idempotencyKey: null, log: app.log, exec },
        );
      const unpause = (owner: string, itemId: string, onChanged?: () => Promise<void>) =>
        changeItemLifecycle({ item_id: itemId, action: 'unpause', actor: `account:${owner}`, mayChange: () => true, onChanged, log: app.log });

      it('an unpause sent while a withdrawal is being recorded is refused', async () => {
        const { owner, headers, itemId } = await consentedProfile();
        await changeLifecycle(headers, itemId, 'pause');
        const { resumed } = await db.transaction(async (tx) => {
          expect(await withdraw(owner, itemId, tx)).toMatchObject({ ok: true });
          const pending = unpause(owner, itemId);
          await Promise.race([pending, lockWait()]);
          return { resumed: pending };
        });
        expect(await resumed).toEqual({ consentWithdrawn: 'profile' });
        expect(await lifecycleOf(itemId)).toBe('paused');
      });

      it('a withdrawal sent while an unpause is being written pauses the profile again', async () => {
        const { owner, headers, itemId } = await consentedProfile();
        await changeLifecycle(headers, itemId, 'pause');
        let withdrawal: ReturnType<typeof withdraw> | undefined;
        const resumed = await unpause(owner, itemId, async () => {
          withdrawal = withdraw(owner, itemId);
          await Promise.race([withdrawal, lockWait()]);
        });
        expect(resumed).toMatchObject({ lifecycle_status: 'live' });
        expect(await withdrawal).toMatchObject({ ok: true, changed: { item_id: itemId } });
        expect(await lifecycleOf(itemId)).toBe('paused');
      });

      it('sent together over HTTP, the profile never ends live', async () => {
        const { headers, itemId } = await consentedProfile();
        for (let i = 0; i < 5; i += 1) {
          await changeLifecycle(headers, itemId, 'pause');
          await Promise.all([
            send('POST', '', headers, profileConsent(itemId, WITHDRAWN)),
            changeLifecycle(headers, itemId, 'unpause'),
          ]);
          expect(await lifecycleOf(itemId)).toBe('paused');
          await send('POST', '', headers, profileConsent(itemId));
          await changeLifecycle(headers, itemId, 'unpause');
        }
      });
    });

    it('refuses to withdraw action consent (422)', async () => {
      const owner = await seedParticipant();
      const itemId = await seedItem(owner);
      const res = await send('POST', '', await ownerSession(owner), {
        network,
        category: 'action',
        item_id: itemId,
        action_type: 'connect',
        stage: 'initiate',
        decision: 'withdrawn',
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().code).toBe('consent_not_withdrawable');
    });

    it('records action consent at the initiate stage', async () => {
      const owner = await seedParticipant();
      const itemId = await seedItem(owner);
      const res = await send('POST', '', await ownerSession(owner), {
        network,
        category: 'action',
        item_id: itemId,
        action_type: 'connect',
        stage: 'initiate',
        version: 1,
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ category: 'action', action_type: 'connect', stage: 'initiate', item_id: itemId });
    });

    it('replays the answer for a repeated Idempotency-Key', async () => {
      const owner = await seedParticipant();
      const headers = { ...(await ownerSession(owner)), 'idempotency-key': randomUUID() };
      const first = await send('POST', '', headers, terms());
      const second = await send('POST', '', headers, terms());
      expect(second.statusCode).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.json().consent_record_id).toBe(first.json().consent_record_id);
      const rows = await rowsOf(owner);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.idempotencyKey).toBe(headers['idempotency-key']);
    });

    it('answers 405 with Allow to PATCH, PUT and DELETE: records never change (§2h)', async () => {
      const owner = await seedParticipant();
      const headers = await ownerSession(owner);
      const id = (await send('POST', '', headers, terms())).json().consent_record_id;
      for (const method of ['PATCH', 'PUT', 'DELETE'] as const) {
        const one = await app.inject({ method, url: `/api/v1/consent-records/${id}`, headers });
        expect(one.statusCode, one.body).toBe(405);
        expect(one.headers.allow).toBe('GET');
        expect(one.json().code).toBe('method_not_allowed');
        const all = await app.inject({ method, url: '/api/v1/consent-records', headers });
        expect(all.statusCode).toBe(405);
        expect(all.headers.allow).toBe('GET, POST');
      }
      expect(await rowsOf(owner)).toHaveLength(1);
    });

    it('concurrent requests with one Idempotency-Key write one row and give one answer', async () => {
      const owner = await seedParticipant();
      const headers = { ...(await ownerSession(owner)), 'idempotency-key': randomUUID() };
      const answers = await Promise.all([0, 1, 2, 3].map(() => send('POST', '', headers, terms())));
      for (const a of answers) expect(a.statusCode, a.body).toBe(201);
      expect(new Set(answers.map((a) => a.json().consent_record_id)).size).toBe(1);
      expect(await rowsOf(owner)).toHaveLength(1);
    });

    it('a repeat without a key answers 200 with the held record and adds no row (§2f)', async () => {
      const owner = await seedParticipant();
      const headers = await ownerSession(owner);
      const first = await send('POST', '', headers, terms());
      expect(first.statusCode, first.body).toBe(201);
      expect(first.json().is_current).toBe(true);
      const again = await send('POST', '', headers, terms());
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json().consent_record_id).toBe(first.json().consent_record_id);
      expect(await rowsOf(owner)).toHaveLength(1);
    });
  });

  describe('org callers (F/J/S)', () => {
    it('has no consent route for a QR (narrowed) caller', async () => {
      const person = await seedParticipant({ org: narrowedOrg });
      const res = await send('POST', '', await asNarrowed(), terms({ account_id: person }));
      expect(res.statusCode, res.body).toBe(403);
      expect(await rowsOf(person)).toHaveLength(0);
    });

    it('lets the onboarding org record account consent, with the org and channel recorded', async () => {
      const person = await seedParticipant({ org: aggA, age: 30 });
      const res = await send('POST', '', await asService(aggA), terms({ account_id: person, channel: 'voice' }));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({
        on_behalf_org_id: aggA,
        channel: 'voice',
        actor: `service:${SERVICE_CLIENT}`,
      });
    });

    it('runs the /accounts age gates: a minor is u18_not_allowed, an unknown age on a gated network age_required', async () => {
      const caller = await asService(aggA);
      const minor = await seedParticipant({ org: aggA, age: 15 });
      expect((await send('POST', '', caller, terms({ account_id: minor }))).json().code).toBe('u18_not_allowed');
      const unknown = await seedParticipant({ org: aggA });
      expect((await send('POST', '', caller, terms({ account_id: unknown }))).json().code).toBe('age_required');
    });

    it('needs account_id (400) and hides an account the org cannot reach (404)', async () => {
      const person = await seedParticipant({ org: aggA });
      const caller = await asService(aggB);
      expect((await send('POST', '', caller, terms())).statusCode).toBe(400);
      const res = await send('POST', '', caller, terms({ account_id: person }));
      expect(res.statusCode).toBe(404);
    });

    it('refuses an org giving account consent again after the holder withdrew it; the holder can', async () => {
      const person = await seedParticipant({ org: aggA, age: 30 });
      const caller = await asService(aggA);
      expect((await send('POST', '', caller, terms({ account_id: person }))).statusCode).toBe(201);
      const holder = await ownerSession(person);
      expect((await send('POST', '', holder, terms({ decision: 'withdrawn', version: undefined }))).statusCode).toBe(201);
      const again = await send('POST', '', caller, terms({ account_id: person }));
      expect(again.statusCode, again.body).toBe(422);
      expect(again.json().code).toBe('consent_required');
      expect((await send('POST', '', holder, terms())).statusCode).toBe(201);
    });

    it('refuses an org withdrawing account consent (422)', async () => {
      const person = await seedParticipant({ org: aggA });
      const res = await send('POST', '', await asService(aggA), terms({ account_id: person, decision: 'withdrawn' }));
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('consent_not_withdrawable');
    });

    it('a coordinator records profile consent only for a profile in custody', async () => {
      const person = await seedParticipant({ org: aggA, age: 30 });
      const inCustody = await seedItem(person, { custodian: aggA });
      const elsewhere = await seedItem(person, { custodian: aggB });
      const caller = await asCoordinator(aggA);
      await send('POST', '', caller, [terms({ account_id: person }), privacy({ account_id: person })]);
      const ok = await send('POST', '', caller, {
        network,
        account_id: person,
        category: 'profile_creation',
        item_id: inCustody,
        version: 1,
      });
      expect(ok.statusCode, ok.body).toBe(201);
      expect(ok.json().actor).toBe(`service:${SERVICE_CLIENT}`);
      const hidden = await send('POST', '', caller, {
        network,
        account_id: person,
        category: 'profile_creation',
        item_id: elsewhere,
        version: 1,
      });
      expect(hidden.statusCode).toBe(404);
      expect(hidden.json().code).toBe('item_not_found');
    });

    it("refuses an org on a minor's profile with u18_not_allowed", async () => {
      const person = await seedParticipant({ org: aggA, age: 40 });
      const minorItem = await seedItem(person, { custodian: aggA, subjectBirthYear: new Date().getFullYear() - 12 });
      const res = await send('POST', '', await asService(aggA), {
        network,
        account_id: person,
        category: 'profile_creation',
        item_id: minorItem,
        version: 1,
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().code).toBe('u18_not_allowed');
    });
  });

  describe('reads (C2, C3, include=consent)', () => {
    it('lists newest first, filters, pages by cursor, and gives the latest per key', async () => {
      const owner = await seedParticipant();
      const headers = await ownerSession(owner);
      await send('POST', '', headers, [terms(), privacy()]);
      await send('POST', '', headers, terms({ decision: 'withdrawn', version: undefined }));

      const all = await send('GET', '', headers);
      expect(all.statusCode, all.body).toBe(200);
      const rows = all.json().data as Array<{ category: string; decision: string; is_current: boolean }>;
      expect(rows.map((r) => [r.category, r.decision])).toEqual([
        ['platform_terms', 'withdrawn'],
        ['privacy', 'given'],
        ['platform_terms', 'given'],
      ]);
      expect(rows.map((r) => r.is_current)).toEqual([false, true, false]);

      const latest = await send('GET', '?latest=true&category=platform_terms,privacy', headers);
      expect((latest.json().data as unknown[]).length).toBe(2);

      const first = await send('GET', '?limit=2', headers);
      expect(first.json().data).toHaveLength(2);
      const cursor = first.json().next_cursor as string;
      const second = await send('GET', `?limit=2&cursor=${cursor}`, headers);
      expect(second.json().data).toHaveLength(1);
      expect(second.json()).not.toHaveProperty('next_cursor');
      expect((await send('GET', '?cursor=bad', headers)).statusCode).toBe(400);
    });

    it('reads one record with a fixed ETag, and hides another person\'s', async () => {
      const owner = await seedParticipant();
      const created = await send('POST', '', await ownerSession(owner), terms());
      const id = created.json().consent_record_id as string;
      const res = await send('GET', `/${id}`, await ownerSession(owner));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers.etag).toBe(`"${id}"`);
      expect(res.json()).toMatchObject({ consent_record_id: id, is_current: true });
      const other = await seedParticipant();
      const hidden = await send('GET', `/${id}`, await ownerSession(other));
      expect(hidden.statusCode).toBe(404);
      expect(hidden.json().code).toBe('consent_record_not_found');
    });

    it('an org sees the account rows and only the profile rows in its custody', async () => {
      const person = await seedParticipant({ org: aggA });
      const inCustody = await seedItem(person, { custodian: aggA });
      const elsewhere = await seedItem(person, { custodian: aggB });
      const ownerHeaders = await ownerSession(person);
      await send('POST', '', ownerHeaders, [terms(), privacy()]);
      for (const itemId of [inCustody, elsewhere]) {
        await send('POST', '', ownerHeaders, { network, category: 'profile_creation', item_id: itemId, version: 1 });
      }
      const caller = await asService(aggA);
      const res = await send('GET', `?account_id=${person}`, caller);
      expect(res.statusCode, res.body).toBe(200);
      const items_ = (res.json().data as Array<{ item_id: string | null }>).map((r) => r.item_id);
      expect(items_).toContain(inCustody);
      expect(items_).not.toContain(elsewhere);
      expect((await send('GET', `?account_id=${person}&item_id=${elsewhere}`, caller)).statusCode).toBe(404);
      expect((await send('GET', '', caller)).statusCode).toBe(400);
      // A colleague of the coordinator sees the account rows but no profile's.
      const colleague = await send('GET', `?account_id=${person}`, await asCoordinator(aggA, randomUUID()));
      expect(colleague.statusCode, colleague.body).toBe(200);
      expect((colleague.json().data as Array<{ item_id: string | null }>).every((r) => r.item_id === null)).toBe(true);
      // The other org holds the other profile, so it sees that one and not the first.
      const other = await send('GET', `?account_id=${person}&category=profile_creation`, await asService(aggB));
      expect((other.json().data as Array<{ item_id: string }>).map((r) => r.item_id)).toEqual([elsewhere]);
      const stranger = await seedParticipant();
      expect((await send('GET', `?account_id=${stranger}`, caller)).statusCode).toBe(404);
    });

    it('GET /accounts/{id} carries age_known, is_minor and include=consent', async () => {
      const person = await seedParticipant({ age: 30 });
      const headers = await ownerSession(person);
      await send('POST', '', headers, [terms(), privacy()]);
      const plain = await send('GET', `/${person}`, headers, undefined, '/api/v1/users');
      expect(plain.statusCode, plain.body).toBe(200);
      expect(plain.json()).toMatchObject({ age_known: true, is_minor: false });
      expect(plain.json()).not.toHaveProperty('consent');
      const withConsent = await send('GET', `/${person}?include=consent`, headers, undefined, '/api/v1/users');
      const categories = (withConsent.json().consent as Array<{ category: string }>).map((c) => c.category).sort();
      expect(categories).toEqual(['platform_terms', 'privacy']);
      const unknown = await seedParticipant();
      const noAge = await send('GET', `/${unknown}`, await ownerSession(unknown), undefined, '/api/v1/users');
      expect(noAge.json()).toMatchObject({ age_known: false, is_minor: false });
    });

    it('GET /items/{id}?include=consent gives the latest profile consent record', async () => {
      const owner = await seedParticipant();
      const headers = await ownerSession(owner);
      const itemId = await seedItem(owner);
      await send('POST', '', headers, [terms(), privacy()]);
      await send('POST', '', headers, { network, category: 'profile_creation', item_id: itemId, version: 1 });
      const res = await send('GET', `/${itemId}?include=consent`, headers, undefined, '/api/v1/items');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().consent).toMatchObject({
        profile_creation: true,
        record: { item_id: itemId, decision: 'given', is_current: true },
      });
    });
  });
});

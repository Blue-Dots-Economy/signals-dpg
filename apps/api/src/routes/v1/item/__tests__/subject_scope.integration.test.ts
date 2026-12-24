/**
 * A child's own session on the guardian's account (minor session T5/T6)
 * against real Postgres and Redis, a loopback JWKS, a fake OPA and real `sid`
 * browser sessions bound to identity rows. Two siblings share the guardian's
 * phone (one contact, two child rows); every route open to a child session is
 * checked to show only that child's profiles, and every write to need a fresh
 * guardian code.
 *
 * Run:
 *   docker compose up -d db redis
 *   SERVED_DOMAINS=blue_dot/seeker NETWORK_CONFIG_LOCAL_FILE=../../examples/schemas/blue_dot/network.json \
 *     pnpm --filter api test:integration src/routes/v1/item/__tests__/subject_scope.integration.test.ts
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

vi.mock('@/services/auth/participant_identity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth/participant_identity')>()),
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
}));
vi.mock('@/utils/notificationClient', () => ({ getNotificationClient: () => undefined }));
vi.mock('@/notifications/notify_item_lifecycle', () => ({ dispatchItemLifecycleNotification: async () => {} }));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const served = (process.env.SERVED_DOMAINS ?? '').split(',');
const describeIf = pg_url && served[0] === 'blue_dot/seeker' ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const KID = 'subject-scope-test-key';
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
const schemaCache = isolateSchemaCache('subject-scope-items');

const { db } = await import('@api/db/postgres/drizzle_config');
const { redis } = await import('@api/db/secondary/redis');
const { consent_record, profile_contact, user_identities } = await import('@api/db/postgres/schema');
const { items } = await import('@dpg/database');
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { deleteAccount, insertChildIdentity, readContactKeys, findIdentitiesBySubject } = await import('@/services/accounts/account_store');
const { createSession } = await import('@/services/auth/browser_session');
const { keycloakConfig } = await import('@/config');
const { generateMinimalItemState, resolveBindings } = await import('../../__tests__/integration_helpers');
const { default: accounts_routes } = await import('../../accounts/accounts_routes');
const { default: items_routes } = await import('../items_routes');
const { default: consent_records_routes } = await import('../../consent_records/consent_records_routes');
const { default: guardian_sign_offs_routes } = await import('../../guardian_sign_offs/guardian_sign_offs_routes');
const { registerRouteAccess } = await import('@/plugins/route_access');

type Headers = Record<string, string>;

let app: FastifyInstance;
let network = '';
let domain = '';
let itemType = '';
let itemState: Record<string, unknown> = {};
const accountIds: string[] = [];

let guardianId = '';
let childA = '';
let childB = '';
let guardianHeaders: Headers = {};
let headersA: Headers = {};
let headersB: Headers = {};
// The guardian's adult profile, an unlinked ward profile on the shared phone,
// and one profile created in each sibling's own session.
let guardianProfile = '';
let unlinkedWard = '';
let profileA = '';
let profileB = '';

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

/** A browser session for the guardian's sign-in, bound to `identityId` when given. */
const session = async (sub: string, identityId?: string): Promise<Headers> => {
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
    ...(identityId ? { identityId } : {}),
  });
  return { cookie: `sid=${sid}`, 'x-csrf-token': csrf };
};

type Payload = Record<string, unknown> | Array<Record<string, unknown>>;
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const inject = (method: Method, url: string, headers: Headers, payload?: Payload) =>
  app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });

/** The request, then its repeat with the guardian's code after the 428. */
const approved = async (method: Method, url: string, headers: Headers, payload?: Payload) => {
  // Every challenge goes to the one guardian contact; its hourly send limit is not under test here.
  const sent = await redis.keys('guardian_otp:crl:*');
  if (sent.length > 0) await redis.del(...sent);
  const first = await inject(method, url, headers, payload);
  expect(first.statusCode, first.body).toBe(428);
  return inject(method, url, { ...headers, 'x-guardian-otp': TEST_OTP }, payload);
};

/** A refusal answered before any guardian code is sent. */
const refusedBeforeCode = async (headers: Headers, payload: Payload) => {
  const before = (await redis.keys('guardian_otp:code:*')).length;
  const res = await inject('POST', '/api/v1/guardian-sign-offs', headers, payload);
  expect((await redis.keys('guardian_otp:code:*')).length).toBe(before);
  return res;
};

/** A target the child does not hold: the route's 404 at once, and no code is sent. */
const refusedUnasked = async (method: Method, url: string, headers: Headers, payload?: Payload) => {
  const before = (await redis.keys('guardian_otp:code:*')).length;
  const res = await inject(method, url, headers, payload);
  expect(res.statusCode, res.body).toBe(404);
  expect(await redis.keys('guardian_otp:code:*')).toHaveLength(before);
  return res;
};

const minorBody = (extra: Record<string, unknown> = {}) => ({
  item_network: network,
  item_domain: domain,
  item_type: itemType,
  item_state: itemState,
  subject_birth_year: YEAR - 13,
  consent: { category: 'profile_creation', version: 1 },
  ...extra,
});

const idsOf = (body: string): string[] =>
  (JSON.parse(body) as { data: Array<{ item_id: string }> }).data.map((d) => d.item_id).sort();

const etagOf = async (headers: Headers, itemId: string) => {
  const res = await inject('GET', `/api/v1/items/${itemId}`, headers);
  expect(res.statusCode, res.body).toBe(200);
  return String(res.headers.etag);
};

describeIf('child session scope (integration, minor session T5/T6)', () => {
  beforeAll(async () => {
    await schemaCache.warm();
    const bindings = await resolveBindings();
    network = bindings.primary.network;
    domain = bindings.primary.domain;
    itemType = bindings.primary.item_type;
    itemState = generateMinimalItemState(bindings.primary.schema);

    guardianId = randomUUID();
    await seedAccount(guardianId, { accountType: 'participant', account: { age: 40 } });
    accountIds.push(guardianId);
    const keys = await readContactKeys(guardianId);
    if (!keys?.contactId) throw new Error('guardian has no contact');
    const sub = `sub-${guardianId}`;
    const rows = await db.transaction(async (tx) =>
      Promise.all(
        ['Asha', 'Bala'].map(async (label) => {
          const inserted = await insertChildIdentity(tx, {
            subject: sub,
            userId: guardianId,
            subjectContactId: keys.contactId ?? '',
            label,
            actor: 'service:integration-test',
          });
          if (!inserted.ok) throw new Error(inserted.code);
          return inserted.row.id;
        }),
      ),
    );
    [childA = '', childB = ''] = rows;

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    registerRouteAccess(app);
    await app.register(accounts_routes, { prefix: '/api/v1/accounts' });
    await app.register(items_routes, { prefix: '/api/v1/items' });
    await app.register(consent_records_routes, { prefix: '/api/v1/consent-records' });
    await app.register(guardian_sign_offs_routes, { prefix: '/api/v1/guardian-sign-offs' });
    await app.ready();

    // With three rows on one sign-in the guardian, too, picks a row first.
    const [owner] = await findIdentitiesBySubject(sub);
    if (owner?.role !== 'owner') throw new Error('guardian has no owner row');
    guardianHeaders = await session(sub, owner.id);
    headersA = await session(sub, childA);
    headersB = await session(sub, childB);

    const consent = { category: 'profile_creation', version: 1 };
    const own = await inject('POST', '/api/v1/items', guardianHeaders, {
      item_network: network,
      item_domain: domain,
      item_type: itemType,
      item_state: itemState,
      consent,
    });
    expect(own.statusCode, own.body).toBe(201);
    guardianProfile = own.json().item_id;
    const ward = await inject('POST', '/api/v1/items', guardianHeaders, minorBody({ subject_contact: { email: `ward-${run}@signals.local` } }));
    expect(ward.statusCode, ward.body).toBe(201);
    unlinkedWard = ward.json().item_id;

    const a = await approved('POST', '/api/v1/items', headersA, minorBody());
    expect(a.statusCode, a.body).toBe(201);
    profileA = a.json().item_id;
    const b = await approved('POST', '/api/v1/items', headersB, minorBody());
    expect(b.statusCode, b.body).toBe(201);
    profileB = b.json().item_id;
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    schemaCache.cleanup();
    await app?.close();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
    await new Promise<void>((resolve) => opaServer.close(() => resolve()));
    if (accountIds.length > 0) {
      const owned = db.select({ id: items.item_id }).from(items).where(inArray(items.created_by, accountIds));
      await db.delete(profile_contact).where(inArray(profile_contact.itemId, owned));
      await deleteConsentRecords(inArray(consent_record.userId, accountIds));
      await db.delete(items).where(inArray(items.created_by, accountIds));
      await db.delete(user_identities).where(and(inArray(user_identities.userId, accountIds), eq(user_identities.role, 'child')));
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
  });

  describe('POST /items', () => {
    it('scoped create links the subject row to the scope identity', async () => {
      const [row] = await db
        .select({ identity: profile_contact.subjectIdentityId, contact: profile_contact.contactId })
        .from(profile_contact)
        .where(and(eq(profile_contact.itemId, profileA), eq(profile_contact.role, 'subject')));
      const keys = await readContactKeys(guardianId);
      expect(row).toEqual({ identity: childA, contact: keys?.contactId });
      const [item] = await db.select({ year: items.subject_birth_year }).from(items).where(eq(items.item_id, profileA));
      expect(item?.year).toBe(YEAR - 13);
    });

    it('scoped create with subject_contact is 422', async () => {
      const res = await approved('POST', '/api/v1/items', headersA, minorBody({ subject_contact: { email: `x-${run}@signals.local` } }));
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error).toBe('SUBJECT_SCOPE_MISMATCH');
    });

    const consentRows = async () =>
      (await db.select({ id: consent_record.id }).from(consent_record).where(eq(consent_record.userId, guardianId))).length;
    const statusOf = async (itemId: string) =>
      (await db.select({ s: items.lifecycle_status }).from(items).where(eq(items.item_id, itemId)))[0]?.s;
    // Removed after the check so the list tests below keep their fixed profiles.
    const drop = async (itemId: string) => {
      await db.delete(profile_contact).where(eq(profile_contact.itemId, itemId));
      await db.delete(items).where(eq(items.item_id, itemId));
    };

    it('a child create on a consent-required domain is 201 draft without consent, and writes no consent row', async () => {
      const before = await consentRows();
      const res = await approved('POST', '/api/v1/items', headersA, minorBody({ consent: undefined }));
      expect(res.statusCode, res.body).toBe(201);
      expect(await statusOf(res.json().item_id)).toBe('draft');
      expect(await consentRows()).toBe(before);
      await drop(res.json().item_id);
    });

    it('a consent block sent from a child session is accepted and ignored', async () => {
      const before = await consentRows();
      const res = await approved('POST', '/api/v1/items', headersA, minorBody());
      expect(res.statusCode, res.body).toBe(201);
      expect(await statusOf(res.json().item_id)).toBe('draft');
      expect(await consentRows()).toBe(before);
      await drop(res.json().item_id);
    });

    it("the guardian's own create still needs consent", async () => {
      const res = await inject('POST', '/api/v1/items', guardianHeaders, {
        item_network: network,
        item_domain: domain,
        item_type: itemType,
        item_state: itemState,
      });
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error).toBe('CONSENT_REQUIRED');
    });

    it("scoped create without subject_birth_year is 422", async () => {
      const res = await approved('POST', '/api/v1/items', headersA, minorBody({ subject_birth_year: undefined }));
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().error).toBe('SUBJECT_BIRTH_YEAR_REQUIRED');
    });
  });

  describe('GET /items', () => {
    it("scoped list returns only this child's profiles", async () => {
      const res = await inject('GET', '/api/v1/items', headersA);
      expect(res.statusCode, res.body).toBe(200);
      expect(idsOf(res.body)).toEqual([profileA]);
    });

    it('two siblings on one contact see disjoint lists', async () => {
      const [a, b, guardian] = await Promise.all([
        inject('GET', '/api/v1/items?include=total', headersA),
        inject('GET', '/api/v1/items?include=total', headersB),
        inject('GET', '/api/v1/items', guardianHeaders),
      ]);
      expect(idsOf(a.body)).toEqual([profileA]);
      expect(idsOf(b.body)).toEqual([profileB]);
      expect(a.json().total).toBe(1);
      expect(idsOf(guardian.body)).toEqual([guardianProfile, unlinkedWard, profileA, profileB].sort());
    });

    it("an item_id filter naming a sibling's or the guardian's profile matches nothing", async () => {
      const res = await inject('GET', `/api/v1/items?item_id=${profileB},${guardianProfile},${unlinkedWard}`, headersA);
      expect(res.statusCode, res.body).toBe(200);
      expect(idsOf(res.body)).toEqual([]);
    });
  });

  describe('GET /items/{item_id}', () => {
    it.each([
      ['the sibling', () => profileB],
      ["the guardian's own", () => guardianProfile],
      ['an unlinked ward', () => unlinkedWard],
    ])("%s profile is 404 to a child session", async (_name, id) => {
      const res = await inject('GET', `/api/v1/items/${id()}`, headersA);
      expect(res.statusCode, res.body).toBe(404);
    });

    it("the child's own profile reads; a reveal needs the guardian", async () => {
      expect((await inject('GET', `/api/v1/items/${profileA}`, headersA)).statusCode).toBe(200);
      const reveal = await inject('GET', `/api/v1/items/${profileA}?reveal=private_state`, headersA);
      expect(reveal.statusCode, reveal.body).toBe(428);
    });
  });

  describe('PATCH /items/{item_id} and POST /items/{item_id}/lifecycle', () => {
    it("a sibling's or an unknown profile is 404, and the guardian is sent no code", async () => {
      const etag = await etagOf(guardianHeaders, profileB);
      const patch = await refusedUnasked('PATCH', `/api/v1/items/${profileB}`, { ...headersA, 'if-match': etag, 'content-type': 'application/merge-patch+json' }, { item_state: itemState });
      expect(patch.statusCode, patch.body).toBe(404);
      const lifecycle = await refusedUnasked('POST', `/api/v1/items/${profileB}/lifecycle`, { ...headersA, 'if-match': etag }, { action: 'pause' });
      expect(lifecycle.statusCode, lifecycle.body).toBe(404);
      await refusedUnasked('POST', `/api/v1/items/${randomUUID()}/lifecycle`, { ...headersA, 'if-match': etag }, { action: 'pause' });
    });

    it("the child's own profile updates once the guardian approves", async () => {
      const etag = await etagOf(headersA, profileA);
      const headers = { ...headersA, 'if-match': etag, 'content-type': 'application/merge-patch+json' };
      const patch = await approved('PATCH', `/api/v1/items/${profileA}`, headers, { item_state: itemState });
      expect(patch.statusCode, patch.body).toBe(200);
    });
  });

  describe('DELETE /items/{item_id}', () => {
    it("a child deletes its own draft once the guardian approves, never a sibling's", async () => {
      // A minor's profile stays a draft until the guardian's profile consent.
      const draft = await approved('POST', '/api/v1/items', headersA, minorBody());
      expect(draft.statusCode, draft.body).toBe(201);
      const draftId: string = draft.json().item_id;
      const [row] = await db.select({ status: items.lifecycle_status }).from(items).where(eq(items.item_id, draftId));
      expect(row?.status).toBe('draft');

      const sibling = await refusedUnasked('DELETE', `/api/v1/items/${draftId}`, { ...headersB, 'if-match': '*' });
      expect(sibling.statusCode, sibling.body).toBe(404);

      const res = await approved('DELETE', `/api/v1/items/${draftId}`, { ...headersA, 'if-match': '*' });
      expect(res.statusCode, res.body).toBe(204);
      expect(await db.select().from(items).where(eq(items.item_id, draftId))).toHaveLength(0);
    });
  });

  describe('the guardian code', () => {
    it('an OTP cannot be reused', async () => {
      const first = await approved('POST', '/api/v1/items', headersA, minorBody({ subject_contact: { email: `y-${run}@signals.local` } }));
      expect(first.statusCode).toBe(422);
      const again = await inject('POST', '/api/v1/items', { ...headersA, 'x-guardian-otp': TEST_OTP }, minorBody());
      expect(again.statusCode, again.body).toBe(403);
      expect(again.json().error).toBe('GUARDIAN_OTP_INVALID');
    });

    it("the guardian's own session is never asked for one", async () => {
      const etag = await etagOf(guardianHeaders, guardianProfile);
      const res = await inject('PATCH', `/api/v1/items/${guardianProfile}`, {
        ...guardianHeaders,
        'if-match': etag,
        'content-type': 'application/merge-patch+json',
      }, { item_state: itemState });
      expect(res.statusCode, res.body).toBe(200);
    });
  });

  describe('accounts', () => {
    it("GET /accounts/{id} lists only this child's profiles", async () => {
      const res = await inject('GET', `/api/v1/accounts/${guardianId}`, headersB);
      expect(res.statusCode, res.body).toBe(200);
      const held = (res.json().held_items as Array<{ item_id: string }>).map((h) => h.item_id);
      expect(held).toEqual([profileB]);
      // Account flags are the guardian's, not the child's.
      expect(res.json()).not.toHaveProperty('terms_accepted');
      expect(res.json()).not.toHaveProperty('contact_verified');
    });

    it('the guardian still gets the account flags', async () => {
      const res = await inject('GET', `/api/v1/accounts/${guardianId}`, guardianHeaders);
      expect(res.json()).toHaveProperty('terms_accepted');
      expect(res.json()).toHaveProperty('contact_verified');
    });

    it('scoped PATCH is 403', async () => {
      const res = await inject('PATCH', `/api/v1/accounts/${guardianId}`, { ...headersA, 'content-type': 'application/merge-patch+json' }, { age: 12 });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error).toBe('SESSION_SCOPE_NOT_ALLOWED');
    });
  });

  describe('/consent-records (#1061)', () => {
    it('refuses account consent in a child session, before any code is sent', async () => {
      const before = (await redis.keys('guardian_otp:code:*')).length;
      const res = await inject('POST', '/api/v1/consent-records', headersA, {
        network,
        category: 'platform_terms',
        version: 1,
      });
      expect(res.statusCode, res.body).toBe(403);
      expect((await redis.keys('guardian_otp:code:*')).length).toBe(before);
      expect(res.json().code).toBe('subject_scope_forbidden');
    });

    it("records the child's profile consent as the guardian's, after the code", async () => {
      // The guardian's own account consent comes first, from the guardian's session.
      const account = await inject('POST', '/api/v1/consent-records', guardianHeaders, [
        { network, category: 'platform_terms', version: 1 },
        { network, category: 'privacy', version: 1 },
      ]);
      expect(account.json().summary, account.body).toMatchObject({ succeeded: 2 });
      const res = await approved('POST', '/api/v1/consent-records', headersA, {
        network,
        category: 'profile_creation',
        item_id: profileA,
        version: 1,
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ item_id: profileA, given_by: 'guardian', variant: 'u18', account_id: guardianId });
    });

    it("hides a sibling's profile from a child session, before any code is sent", async () => {
      await refusedUnasked('POST', '/api/v1/consent-records', headersA, {
        network,
        category: 'profile_creation',
        item_id: profileB,
        version: 1,
      });
    });

    it("lists only the child's profile rows and the account's terms and privacy", async () => {
      const res = await inject('GET', '/api/v1/consent-records?limit=100', headersA);
      expect(res.statusCode, res.body).toBe(200);
      const rows = res.json().data as Array<{ item_id: string | null; category: string }>;
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        if (r.item_id === null) expect(['platform_terms', 'privacy']).toContain(r.category);
        else expect(r.item_id).toBe(profileA);
      }
      const sibling = await inject('GET', `/api/v1/consent-records?item_id=${profileB}`, headersA);
      expect(sibling.statusCode).toBe(404);
      const guardianRows = await inject('GET', `/api/v1/consent-records?item_id=${guardianProfile}`, guardianHeaders);
      expect(guardianRows.statusCode, guardianRows.body).toBe(200);
    });
  });

  describe('/guardian-sign-offs (#1061)', () => {
    const signOff = (itemId: string) => ({
      item_id: itemId,
      network,
      statements: [{ category: 'profile_creation', version: 1 }],
    });

    it('the guardian signs off with one code; every row is the guardian\'s', async () => {
      const res = await approved('POST', '/api/v1/guardian-sign-offs', guardianHeaders, signOff(unlinkedWard));
      expect(res.statusCode, res.body).toBe(201);
      const records = res.json().records as Array<{ category: string; given_by: string; actor: string; item_id: string }>;
      expect(records.map((r) => r.category)).toEqual(['guardian_declaration', 'platform_terms', 'privacy', 'profile_creation']);
      for (const r of records) expect(r).toMatchObject({ given_by: 'guardian', actor: `account:${guardianId}`, item_id: unlinkedWard });
      // The code is used once: the same request with the same code is refused.
      const again = await inject('POST', '/api/v1/guardian-sign-offs', { ...guardianHeaders, 'x-guardian-otp': TEST_OTP }, signOff(unlinkedWard));
      expect(again.statusCode, again.body).toBe(403);
    });

    it("the guardian creates a ward's draft with no inline consent, then the sign-off takes it live (J22)", async () => {
      const { consent: _inline, ...noConsent } = minorBody({ subject_contact: { email: `ward2-${run}@signals.local` } });
      const created = await inject('POST', '/api/v1/items', guardianHeaders, noConsent);
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().lifecycle_status).toBe('draft');
      const wardId = created.json().item_id as string;
      const res = await approved('POST', '/api/v1/guardian-sign-offs', guardianHeaders, signOff(wardId));
      expect(res.statusCode, res.body).toBe(201);
      const [row] = await db.select({ s: items.lifecycle_status }).from(items).where(eq(items.item_id, wardId));
      expect(row?.s).toBe('live');
    });

    it('an adult profile from the guardian still needs inline consent', async () => {
      const { consent: _inline, subject_birth_year: _y, ...adult } = minorBody();
      const res = await inject('POST', '/api/v1/items', guardianHeaders, adult);
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().code).toBe('consent_required');
    });

    it("refuses a stale version before any code, and an adult's profile", async () => {
      const stale = await refusedBeforeCode(guardianHeaders, { ...signOff(unlinkedWard), statements: [{ category: 'profile_creation', version: 99 }] });
      expect(stale.statusCode, stale.body).toBe(409);
      expect(stale.json()).toMatchObject({ code: 'consent_version_stale', current_version: 1 });
      const adult = await refusedBeforeCode(guardianHeaders, signOff(guardianProfile));
      expect(adult.statusCode, adult.body).toBe(422);
    });

    it("a child's stale version is refused before any code is sent, with current_version", async () => {
      const stale = { ...signOff(profileA), statements: [{ category: 'profile_creation', version: 99 }] };
      const signOffRes = await refusedBeforeCode(headersA, stale);
      expect(signOffRes.statusCode, signOffRes.body).toBe(409);
      expect(signOffRes.json()).toMatchObject({ code: 'consent_version_stale', current_version: 1 });

      const before = (await redis.keys('guardian_otp:code:*')).length;
      const record = await inject('POST', '/api/v1/consent-records', headersA, {
        network,
        category: 'profile_creation',
        item_id: profileA,
        version: 99,
      });
      expect(record.statusCode, record.body).toBe(409);
      expect(record.json()).toMatchObject({ code: 'consent_version_stale', current_version: 1 });
      expect((await redis.keys('guardian_otp:code:*')).length).toBe(before);
    });

    it("a child signs off their own profile with the gate's one code; a sibling's is hidden", async () => {
      const res = await approved('POST', '/api/v1/guardian-sign-offs', headersA, signOff(profileA));
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().records.at(-1)).toMatchObject({ category: 'profile_creation', given_by: 'guardian' });
      await refusedUnasked('POST', '/api/v1/guardian-sign-offs', headersA, signOff(profileB));
    });
  });
});

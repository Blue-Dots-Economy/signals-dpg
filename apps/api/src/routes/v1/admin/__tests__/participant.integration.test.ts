/**
 * Plan C Task 4 — integration test for POST /api/v1/admin/participant
 * exercising the tier-aware upsert matrix against a real Postgres.
 *
 * Filename ends in .integration.test.ts so the default vitest config
 * excludes it from `pnpm --filter api test`. Runs via the sibling
 * integration config:
 *
 *   docker compose up -d db redis
 *   pnpm db:init:api
 *   pnpm --filter api test:integration
 *
 * The test fully self-contains the world it exercises:
 *
 *   - seeds two aggregator-type orgs + one network_service-type org, each
 *     pointing at one shared service user, each with its own apikey row
 *     (raw key hashed SHA-256 → base64url to match better-auth's
 *     defaultKeyHasher, the same pattern seed_service_users.ts uses);
 *   - drives 6 cases through the route via app.inject, asserting both the
 *     response body and the resulting DB state where each case is
 *     load-bearing (attribution, item count, item_state mutation, the
 *     read-isolation rule, and the cross-user item_id 403);
 *   - boots Fastify on API_PORT (default 2742) with an EADDRINUSE guard
 *     mirroring Plan A's integration suite.
 *
 * Cleanup: afterAll drops items and consent rows created by every seeded
 * user, deletes their accounts, the apikey and member rows, then the three orgs.
 *
 * Skip conditions: if POSTGRES_URL / POSTGRES_USER are unset the suite
 * is described as `.skip` so CI without a DB stays green.
 *
 * Config-driven: served-domain bindings are resolved from apiConfig at
 * beforeAll. The test passes explicit network/domain/item_type in every
 * request so the route never falls back to hard-coded defaults. A minimal
 * valid item_state is generated from the JSON schema for the first
 * item_type declared in each binding's domain config.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { eq, inArray } from 'drizzle-orm';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  generateMinimalItemState,
  nonPrivateFields,
  resolveBindings,
  type ResolvedBinding,
} from '../../__tests__/integration_helpers';
import { apiConfig, authConfig } from '@/config';
import { guardianConsentRequired } from '@/services/minor';
import { getNetworkConfigById } from '@/network_configs';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

// Keycloak is outside this suite: the realm identity is stubbed so onboarding
// reaches the database.
vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const can_run = Boolean(pg_url);
const skip_reason = !pg_url
  ? 'POSTGRES_URL / POSTGRES_USER not set — skipping integration suite'
  : '';

const describeIf = can_run ? describe : describe.skip;

const hash_key = (raw: string) =>
  createHash('sha256').update(raw).digest('base64url');

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describeIf(`POST /api/v1/admin/participant (integration)${
  can_run ? '' : ` — ${skip_reason}`
}`, () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let authSchema: typeof import('../../../../../db/postgres/schema/auth.js');
  let itemsTable: typeof import('@dpg/database').items;
  let consentRecordTable: typeof import('@api/db/postgres/schema')['consent_record'];
  let store: typeof import('@/services/accounts/account_store');

  // Default to the network-config port so the route's downstream
  // partition-ensure / signUp paths see the same host they would in the
  // dev server. EADDRINUSE guarded below.
  const listen_port = Number(process.env.API_PORT ?? 2742);

  const ts = Date.now();

  // Aggregator A onboards the canonical user and reads it back.
  const COORDINATOR = randomUUID();
  const agg_a = {
    org_id: randomUUID(),
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `agg-int-c-a-${ts}`,
  };

  // Aggregator B — used for the agg-b-cant-read-agg-a's-items case.
  const agg_b = {
    org_id: randomUUID(),
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `agg-int-c-b-${ts}`,
  };

  // Network service — drives update_item / insert_item / item-not-owned.
  const ns = {
    org_id: `org_${randomUUID()}`,
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `ns-int-c-${ts}`,
  };

  // One shared service user owns all three apikeys / members — we don't
  // care about distinct service-user identities for this matrix (the
  // route only inspects acting_org.type and acting_org.org_id). Sharing
  // keeps cleanup trivial: one row to delete.
  const svc_user_id = randomUUID();

  // The voice bot: its own service user, the service member of the network
  // service org only, so its key resolves to that org's slug (VOICE_CLIENT_IDS).
  const voice = {
    user_id: randomUUID(),
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
  };

  // Track every onboarded participant so we can drop their items + user
  // rows in afterAll. The first push is the canonical user that drives
  // cases 1–5, the second is the secondary user seeded inside case 6.
  const onboarded_user_ids: string[] = [];

  // Resolved at beforeAll — schema-derived bindings consumed by each test.
  let primary: ResolvedBinding;
  let secondary: ResolvedBinding | null;

  beforeAll(async () => {
    // Lazy-import the DB / database-package surfaces so a CI box without
    // a live DB doesn't blow up on import (drizzle_config builds a Pool
    // eagerly).
    const drizzle_mod = await import('@api/db/postgres/drizzle_config');
    const auth_mod = await import('../../../../../db/postgres/schema/auth.js');
    const database_pkg = await import('@dpg/database');
    db = drizzle_mod.db;
    authSchema = auth_mod;
    itemsTable = database_pkg.items;
    const schema_mod = await import('@api/db/postgres/schema');
    consentRecordTable = schema_mod.consent_record;
    store = await import('@/services/accounts/account_store');

    // Resolve primary + secondary served-domain bindings from env config.
    const resolved = await resolveBindings();
    primary = resolved.primary;
    secondary = resolved.secondary;

    const { admin_routes } = await import('../admin_routes.js');
    const network_routes_mod = await import('../../network/network_routes.js');
    const { default: legacy_item_routes } = await import('../../item/legacy_item_routes.js');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    // /admin/participant's update_item branch loops back through
    // /api/v1/network/schema/... over HTTP to fetch the json-schema for
    // item_state validation, so the network scope has to be reachable on
    // the same listening port (see apiConfig.served_domains → instance_url).
    await app.register(admin_routes, { prefix: '/api/v1/admin' });
    await app.register(legacy_item_routes, { prefix: '/api/v1/item' });
    await app.register(network_routes_mod.default, { prefix: '/api/v1/network' });

    try {
      await app.listen({ port: listen_port, host: '127.0.0.1' });
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e?.code === 'EADDRINUSE') {
        throw new Error(
          `integration test requires port ${listen_port} to be free ` +
            `(set API_PORT). Is the dev server already running?`,
        );
      }
      throw err;
    }

    const { organization, member, apikey } = authSchema;
    const now = new Date();

    // One shared service account backing every apikey / member row.
    const svc = await store.createAccount({
      id: svc_user_id,
      accountType: 'service',
      subject: `svc-c-int-${ts}`,
      name: 'plan-c integration svc',
      email: null,
      emailVerified: false,
      phone: null,
      phoneVerified: false,
      actor: 'service:integration-test',
    });
    if (!svc.ok) throw new Error(`service account seed failed: ${svc.code}`);

    // Three orgs spanning the tier matrix: two aggregator-type, one
    // network_service-type. Type column gates which verdict the helper
    // emits for each case.
    await db.insert(organization).values([
      {
        id: ns.org_id,
        slug: ns.slug,
        name: `${ns.slug} (integration network_service)`,
        type: 'network_service',
        createdAt: now,
      },
    ]);

    // Shared service user is a 'service' member of each org so the
    // acting_org middleware accepts the org_id for any of the three
    // apikeys.
    await db.insert(member).values([
      {
        id: ns.member_id,
        organizationId: ns.org_id,
        userId: svc_user_id,
        role: 'service',
        createdAt: now,
      },
    ]);

    // Three apikeys, one per org — same userId / referenceId since the
    // route picks the acting org from the x-acting-org-id header, not
    // from the apikey row. The hashing matches better-auth's
    // defaultKeyHasher (SHA-256 → base64url, no padding).
    const voiceSvc = await store.createAccount({
      id: voice.user_id,
      accountType: 'service',
      subject: `svc-c-voice-${ts}`,
      name: 'plan-c integration voice',
      email: null,
      emailVerified: false,
      phone: null,
      phoneVerified: false,
      actor: 'service:integration-test',
    });
    if (!voiceSvc.ok) throw new Error(`voice service account seed failed: ${voiceSvc.code}`);
    await db.insert(member).values({
      id: voice.member_id,
      organizationId: ns.org_id,
      userId: voice.user_id,
      role: 'service',
      createdAt: now,
    });
    await db.insert(apikey).values({
      id: voice.apikey_id,
      name: 'voice',
      key: hash_key(voice.raw_key),
      userId: voice.user_id,
      referenceId: voice.user_id,
      configId: 'default',
      start: voice.raw_key.slice(0, 6),
      prefix: 'sk_signals_',
      enabled: true,
      rateLimitEnabled: false,
      createdAt: now,
      updatedAt: now,
    });

    for (const v of [agg_a, agg_b, ns]) {
      await db.insert(apikey).values({
        id: v.apikey_id,
        name: v.slug,
        key: hash_key(v.raw_key),
        userId: svc_user_id,
        referenceId: svc_user_id,
        configId: 'default',
        start: v.raw_key.slice(0, 6),
        prefix: 'sk_signals_',
        enabled: true,
        rateLimitEnabled: false,
        createdAt: now,
        updatedAt: now,
      });
    }
  });

  afterAll(async () => {
    const { organization, member, apikey } = authSchema;
    try {
      if (onboarded_user_ids.length > 0) {
        try {
          await deleteConsentRecords(inArray(consentRecordTable.userId, onboarded_user_ids));
        } catch {
          /* swallow cleanup errors */
        }
        // items has no FK on user.id — delete by created_by explicitly.
        await db
          .delete(itemsTable)
          .where(inArray(itemsTable.created_by, onboarded_user_ids));
        for (const id of onboarded_user_ids) await store.deleteAccount(id);
      }
      await db
        .delete(apikey)
        .where(inArray(apikey.id, [agg_a.apikey_id, agg_b.apikey_id, ns.apikey_id, voice.apikey_id]));
      await db
        .delete(member)
        .where(inArray(member.id, [agg_a.member_id, agg_b.member_id, ns.member_id, voice.member_id]));
      await deleteConsentRecords(eq(consentRecordTable.actorAccountId, voice.user_id));
      await store.deleteAccount(voice.user_id);
      await store.deleteAccount(svc_user_id);
      await db
        .delete(organization)
        .where(inArray(organization.id, [agg_a.org_id, agg_b.org_id, ns.org_id]));
    } catch (err) {
      // Don't mask the actual test failure with a cleanup blow-up.
      // eslint-disable-next-line no-console
      console.error('integration test cleanup failed:', err);
    }
    if (app) await app.close();
  });

  // Shared canonical user identifiers populated by case #1, consumed by
  // cases #2–#5. Case #6 seeds its own secondary user.
  let canonical_user_id: string;
  let canonical_user_email: string;
  let canonical_item_id: string;

  it('agg_A onboards a brand-new user; row exists with onboardedByOrgId = agg_A.org_id, items[0] present', async () => {
    canonical_user_email = `int_c_${randomUUID().slice(0, 6)}@a.test`;
    const initialFixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': agg_a.raw_key,
        'x-acting-org-id': agg_a.org_id,
        'x-acting-coordinator-id': COORDINATOR,
        'content-type': 'application/json',
      },
      payload: {
        email: canonical_user_email,
        name: 'Int C A',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: initialFixture,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_existed).toBe(false);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].item_id).toBeTruthy();
    // POST response now surfaces item_locations (array; [] when no location set)
    expect(Array.isArray(body.items[0].item_locations)).toBe(true);

    canonical_user_id = body.user_id;
    canonical_item_id = body.items[0].item_id;
    onboarded_user_ids.push(canonical_user_id);

    const row = await store.findAccountById(canonical_user_id);
    expect(row).toBeTruthy();
    expect(row?.onboardedByOrgId).toBe(agg_a.org_id);

    const [item] = await db
      .select({ custodian: itemsTable.custodian_org_id })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, canonical_item_id));
    expect(item?.custodian).toBe(agg_a.org_id);
  });

  it('agg_A hits the same user again with item_state — creates ANOTHER profile (#349 always-create)', async () => {
    const sameTriple = (rows: Array<Record<string, unknown>>) =>
      rows.filter(
        (r) =>
          r.item_network === primary.network &&
          r.item_domain === primary.domain &&
          r.item_type === primary.item_type,
      );
    const before = sameTriple(
      await db.select().from(itemsTable).where(eq(itemsTable.created_by, canonical_user_id)),
    );
    expect(before.length).toBeGreaterThan(0); // already has one from the create test

    // Same body, no item_id → a create is always an insert now (not a dedup-to-update).
    const fixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': agg_a.raw_key,
        'x-acting-org-id': agg_a.org_id,
        'x-acting-coordinator-id': COORDINATOR,
        'content-type': 'application/json',
      },
      payload: {
        email: canonical_user_email,
        name: 'doesnt matter',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_existed).toBe(true);
    expect(body.user_id).toBe(canonical_user_id);

    const after = sameTriple(
      await db.select().from(itemsTable).where(eq(itemsTable.created_by, canonical_user_id)),
    );
    // A brand-new same-type row was added.
    expect(after.length).toBe(before.length + 1);
    const returnedId = body.items[0].item_id as string;
    expect(before.map((r) => r.item_id as string)).not.toContain(returnedId);
  });

  it("network_service adding a same-domain profile keeps the custodian of the person's existing profile (#1062)", async () => {
    const email = `int_cust_${randomUUID().slice(0, 6)}@a.test`;
    const payload = {
      email,
      name: 'Int Cust',
      channel: 'bulk',
      network: primary.network,
      domain: primary.domain,
      item_type: primary.item_type,
    };
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': agg_a.raw_key, 'x-acting-org-id': agg_a.org_id, 'x-acting-coordinator-id': COORDINATOR, 'content-type': 'application/json' },
      payload: { ...payload, item_state: generateMinimalItemState(primary.schema) },
    });
    expect(first.statusCode).toBe(200);
    const userId: string = first.json().user_id;
    onboarded_user_ids.push(userId);

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: { ...payload, item_state: generateMinimalItemState(primary.schema) },
    });
    expect(second.statusCode).toBe(200);

    const rows = await db
      .select({ custodian: itemsTable.custodian_org_id })
      .from(itemsTable)
      .where(eq(itemsTable.created_by, userId));
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.custodian)).toEqual([agg_a.org_id, agg_a.org_id]);
  });

  it('onboarding an email that differs only in case finds the existing participant', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': agg_a.raw_key,
        'x-acting-org-id': agg_a.org_id,
        'x-acting-coordinator-id': COORDINATOR,
        'content-type': 'application/json',
      },
      payload: {
        email: canonical_user_email.toUpperCase(),
        name: 'doesnt matter',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user_existed).toBe(true);
    expect(res.json().user_id).toBe(canonical_user_id);
  });

  describe('email and phone matching accounts (#1038)', () => {
    const freshPhone = () => `+9198${randomInt(1e8).toString().padStart(8, '0')}`;
    const freshEmail = () => `int_idm_${randomUUID().slice(0, 8)}@a.test`;
    const onboard = (contact: { email?: string; phone_number?: string }) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: { 'x-api-key': agg_a.raw_key, 'x-acting-org-id': agg_a.org_id, 'x-acting-coordinator-id': COORDINATOR, 'content-type': 'application/json' },
        payload: {
          ...contact,
          name: 'Int Identity',
          channel: 'bulk',
          network: primary.network,
          domain: primary.domain,
          item_type: primary.item_type,
          item_state: generateMinimalItemState(primary.schema),
        },
      });
    const profileCount = async (userId: string) =>
      (await db.select().from(itemsTable).where(eq(itemsTable.created_by, userId))).length;

    // A has an email and a phone, B a phone only.
    const a = { email: freshEmail(), phone_number: freshPhone(), id: '' };
    const b = { phone_number: freshPhone(), id: '' };

    beforeAll(async () => {
      const resA = await onboard({ email: a.email, phone_number: a.phone_number });
      const resB = await onboard({ phone_number: b.phone_number });
      expect(resA.statusCode).toBe(200);
      expect(resB.statusCode).toBe(200);
      a.id = resA.json().user_id;
      b.id = resB.json().user_id;
      onboarded_user_ids.push(a.id, b.id);
    });

    it("A's email with B's phone → 409 IDENTITY_MISMATCH, nothing written", async () => {
      const [beforeA, beforeB] = [await profileCount(a.id), await profileCount(b.id)];

      const res = await onboard({ email: a.email, phone_number: b.phone_number });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'IDENTITY_MISMATCH' });
      expect(await profileCount(a.id)).toBe(beforeA);
      expect(await profileCount(b.id)).toBe(beforeB);
    });

    it('email and phone of the same person → that person', async () => {
      const res = await onboard({ email: a.email, phone_number: a.phone_number });
      expect(res.statusCode).toBe(200);
      expect(res.json().user_id).toBe(a.id);
    });

    it("A's email with a phone nobody has → A", async () => {
      const res = await onboard({ email: a.email, phone_number: freshPhone() });
      expect(res.statusCode).toBe(200);
      expect(res.json().user_id).toBe(a.id);
    });

    it("an email nobody has with B's phone → B", async () => {
      const res = await onboard({ email: freshEmail(), phone_number: b.phone_number });
      expect(res.statusCode).toBe(200);
      expect(res.json().user_id).toBe(b.id);
    });
  });

  // The total cap the server applies: the domain's `profile_limits.total`, else
  // MAX_PROFILES_PER_USER.
  const totalProfileLimit = async (): Promise<number> =>
    (await getNetworkConfigById(primary.network)).domains.find((d) => d.id === primary.domain)
      ?.profile_limits?.total ?? apiConfig.max_profiles_per_user;

  it('per-user profile cap: creating past the total limit returns 409 PROFILE_LIMIT_REACHED', async () => {
    // Fresh user so the count starts clean.
    const limit = await totalProfileLimit();
    const capEmail = `cap-${randomUUID()}@test.local`;
    const capPhone = `+9199${randomInt(1e8).toString().padStart(8, '0')}`;
    const mk = (n: number) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: {
          'x-api-key': ns.raw_key,
          'x-acting-org-id': ns.org_id,
          'content-type': 'application/json',
        },
        payload: {
          email: capEmail,
          phone_number: capPhone,
          name: `Cap User ${n}`,
          channel: 'bulk',
          network: primary.network,
          domain: primary.domain,
          item_type: primary.item_type,
          item_state: generateMinimalItemState(primary.schema),
        },
      });

    // First `limit` creates succeed.
    let capUserId: string | undefined;
    for (let i = 0; i < limit; i++) {
      const ok = await mk(i);
      expect(ok.statusCode).toBe(200);
      capUserId = ok.json().user_id;
    }
    // The next one is rejected by the cap.
    const over = await mk(limit);
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toBe('PROFILE_LIMIT_REACHED');

    // cleanup — only this test user's rows.
    if (capUserId) {
      await db.delete(itemsTable).where(eq(itemsTable.created_by, capUserId));
    }
  });

  it('per-user profile cap: retiring a profile frees a slot (#737)', async () => {
    // The 409 tells a capped participant to retire a profile. Before #737 the
    // count had no lifecycle filter, so doing exactly that changed nothing and
    // the next create was refused again. Retire is set on the row directly:
    // what the cap reads is `lifecycle_status`, and driving the real
    // POST /item/lifecycle would need the owner's session, which this
    // api-key-authenticated harness does not hold.
    const limit = await totalProfileLimit();
    const capEmail = `retirecap-${randomUUID()}@test.local`;
    const capPhone = `+9199${randomInt(1e8).toString().padStart(8, '0')}`;
    const mk = (n: number) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: {
          'x-api-key': ns.raw_key,
          'x-acting-org-id': ns.org_id,
          'content-type': 'application/json',
        },
        payload: {
          email: capEmail,
          phone_number: capPhone,
          name: `Retire Cap User ${n}`,
          channel: 'bulk',
          network: primary.network,
          domain: primary.domain,
          item_type: primary.item_type,
          item_state: generateMinimalItemState(primary.schema),
        },
      });

    let capUserId: string | undefined;
    let firstItemId: string | undefined;
    for (let i = 0; i < limit; i++) {
      const ok = await mk(i);
      expect(ok.statusCode).toBe(200);
      capUserId = ok.json().user_id;
      firstItemId ??= ok.json().items[0].item_id as string;
    }

    // At the cap.
    const blocked = await mk(limit);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toBe('PROFILE_LIMIT_REACHED');
    // …and the message names the action that now works.
    expect(blocked.json().message).toContain('Retire any profile');

    // Retire one. The row stays — retire is not a delete — so this only passes
    // if the count itself excludes it.
    await db
      .update(itemsTable)
      .set({ lifecycle_status: 'retired' })
      .where(eq(itemsTable.item_id, firstItemId as string));

    const afterRetire = await mk(limit);
    expect(afterRetire.statusCode).toBe(200);

    // The retired row was not removed, and the account now holds limit + 1 rows
    // of which `limit` are countable.
    const rows = await db
      .select()
      .from(itemsTable)
      .where(eq(itemsTable.created_by, capUserId as string));
    expect(rows).toHaveLength(limit + 1);
    expect(rows.filter((r) => r.lifecycle_status === 'retired')).toHaveLength(1);

    // …and the freed slot is a single slot, not an exemption: the next create
    // is refused again.
    const blockedAgain = await mk(limit + 1);
    expect(blockedAgain.statusCode).toBe(409);
    expect(blockedAgain.json().error).toBe('PROFILE_LIMIT_REACHED');

    // cleanup — only this test user's rows.
    if (capUserId) {
      await db.delete(itemsTable).where(eq(itemsTable.created_by, capUserId));
    }
  });

  it('per-user cap holds under CONCURRENCY on the insert_item path (no TOCTOU over-insert)', async () => {
    const limit = await totalProfileLimit();
    const ccEmail = `capcc-${randomUUID()}@test.local`;
    const ccPhone = `+9199${randomInt(1e8).toString().padStart(8, '0')}`;
    const mk = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: {
          'x-api-key': ns.raw_key,
          'x-acting-org-id': ns.org_id,
          'content-type': 'application/json',
        },
        payload: {
          email: ccEmail,
          phone_number: ccPhone,
          name: 'Cap CC User',
          channel: 'bulk',
          network: primary.network,
          domain: primary.domain,
          item_type: primary.item_type,
          item_state: generateMinimalItemState(primary.schema),
        },
      });

    // 1) One sequential create so the user exists — subsequent calls hit the
    //    insert_item path (existing user → new profile), the one #349 fixes.
    const first = await mk();
    expect(first.statusCode).toBe(200);
    const ccUserId = first.json().user_id as string;
    const slotsLeft = limit - 1;

    // 2) Fire more concurrent creates than there are free slots. Only `slotsLeft`
    //    may succeed; the rest must be capped. Without the advisory lock holding
    //    across count+insert (the TOCTOU bug), several would read the same count
    //    and over-insert past the cap.
    const attempts = slotsLeft + 3;
    const results = await Promise.all(Array.from({ length: attempts }, () => mk()));
    const ok = results.filter((r) => r.statusCode === 200).length;
    const capped = results.filter(
      (r) => r.statusCode === 409 && r.json().error === 'PROFILE_LIMIT_REACHED',
    ).length;

    expect(ok).toBe(slotsLeft);
    expect(capped).toBe(attempts - slotsLeft);

    // DB truth: exactly `limit` same-type profiles for this user, never more.
    const rows = await db
      .select()
      .from(itemsTable)
      .where(eq(itemsTable.created_by, ccUserId));
    const sameType = rows.filter(
      (r) =>
        r.item_network === primary.network &&
        r.item_domain === primary.domain &&
        r.item_type === primary.item_type,
    );
    expect(sameType.length).toBe(limit);

    // cleanup — only this test user's rows.
    await db.delete(itemsTable).where(eq(itemsTable.created_by, ccUserId));
  });

  it('network_service updates an existing item via item_id; item_state in DB reflects the new payload', async () => {
    const updateFixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email: canonical_user_email,
        name: 'NS Update',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: updateFixture,
        item_id: canonical_item_id,
      },
    });
    expect(res.statusCode).toBe(200);

    const [refreshed] = await db
      .select({ item_state: itemsTable.item_state })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, canonical_item_id))
      .limit(1);
    expect(refreshed).toBeTruthy();
    // Private fields land in item_state as type-aware masks (PII encryption at
    // rest, see 2026-05-28-pii-encryption-at-rest design). The unmasked values
    // live in item_private_state. Round-trip assert on the public-only subset.
    const publicFromFixture = nonPrivateFields(primary.schema, updateFixture);
    const publicFromDb = nonPrivateFields(
      primary.schema,
      refreshed.item_state as Record<string, unknown>,
    );
    expect(publicFromDb).toEqual(publicFromFixture);
  });

  it('network_service inserts an additional item for the same user (secondary served-domain binding); item count goes up by 1', async (ctx) => {
    if (secondary === null) {
      ctx.skip();
      return;
    }

    const before = await db
      .select()
      .from(itemsTable)
      .where(eq(itemsTable.created_by, canonical_user_id));

    const secondaryFixture = generateMinimalItemState(secondary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email: canonical_user_email,
        name: 'NS Insert',
        channel: 'bulk',
        network: secondary.network,
        domain: secondary.domain,
        item_type: secondary.item_type,
        item_state: secondaryFixture,
      },
    });
    expect(res.statusCode).toBe(200);

    const after = await db
      .select()
      .from(itemsTable)
      .where(eq(itemsTable.created_by, canonical_user_id));
    expect(after.length).toBe(before.length + 1);
  });

  it("agg_B trying to read agg_A's user gets user_existed=true but items: []", async () => {
    const probeFixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': agg_b.raw_key,
        'x-acting-org-id': agg_b.org_id,
        'x-acting-coordinator-id': COORDINATOR,
        'content-type': 'application/json',
      },
      payload: {
        email: canonical_user_email,
        name: 'agg_b probe',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: probeFixture,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_existed).toBe(true);
    expect(body.user_id).toBe(canonical_user_id);
    expect(body.items).toEqual([]);
  });

  it("agg_B probing agg_A's MINOR user gets owned_elsewhere, never U18_NOT_ALLOWED (no cross-tenant minor-status leak)", async () => {
    // Regression: the U18/AGE gates must run AFTER the ownership verdict, so a
    // non-owning aggregator can't probe another tenant's minor-status/age. Seed a
    // minor owned by agg_A directly in the DB — the API rejects onboarding a
    // minor, so one can't be created through it.
    const minor_email = `int_minorprobe_${randomUUID().slice(0, 6)}@a.test`;
    const seed = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': agg_a.raw_key,
        'x-acting-org-id': agg_a.org_id,
        'x-acting-coordinator-id': COORDINATOR,
        'content-type': 'application/json',
      },
      payload: {
        email: minor_email,
        name: 'Minor Owned By A',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
      },
    });
    expect(seed.statusCode).toBe(200);
    const minor_user_id: string = seed.json().user_id;
    onboarded_user_ids.push(minor_user_id);
    // Force the stored age to a minor (can't be done via the API).
    await store.updateAccount(minor_user_id, { age: 15 }, 'service:integration-test');

    // agg_B probes with NO age → must get owned_elsewhere, not U18_NOT_ALLOWED.
    const probe = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': agg_b.raw_key,
        'x-acting-org-id': agg_b.org_id,
        'x-acting-coordinator-id': COORDINATOR,
        'content-type': 'application/json',
      },
      payload: {
        email: minor_email,
        name: 'agg_b minor probe',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
      },
    });
    expect(probe.statusCode).toBe(200);
    const probeBody = probe.json();
    expect(probeBody.error).toBeUndefined();
    expect(probeBody.owned_elsewhere).toBe(true);
    expect(probeBody.user_existed).toBe(true);
    expect(probeBody.items).toEqual([]);
  });

  it('network_service with item_id from a different user → 403 ITEM_NOT_OWNED_BY_USER, no writes', async () => {
    // Seed a second user via agg_A so we have an item owned by someone
    // other than the canonical user.
    const other_email = `int_c_${randomUUID().slice(0, 6)}@b.test`;
    const seedFixture = generateMinimalItemState(primary.schema);
    const seed = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': agg_a.raw_key,
        'x-acting-org-id': agg_a.org_id,
        'x-acting-coordinator-id': COORDINATOR,
        'content-type': 'application/json',
      },
      payload: {
        email: other_email,
        name: 'Other Int C',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: seedFixture,
      },
    });
    expect(seed.statusCode).toBe(200);
    const seed_body = seed.json();
    const other_user_id: string = seed_body.user_id;
    const other_item_id: string = seed_body.items[0].item_id;
    onboarded_user_ids.push(other_user_id);

    // Snapshot the canonical user's items so we can assert "no writes"
    // happened against them.
    const before_canonical = await db
      .select({
        item_id: itemsTable.item_id,
        item_state: itemsTable.item_state,
        updated_at: itemsTable.updated_at,
      })
      .from(itemsTable)
      .where(eq(itemsTable.created_by, canonical_user_id));
    const before_other = await db
      .select({
        item_id: itemsTable.item_id,
        item_state: itemsTable.item_state,
        updated_at: itemsTable.updated_at,
      })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, other_item_id))
      .limit(1);

    const badFixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email: canonical_user_email,
        name: 'NS bad update',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: badFixture,
        item_id: other_item_id, // belongs to the OTHER user
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('ITEM_NOT_OWNED_BY_USER');

    // Canonical user untouched.
    const after_canonical = await db
      .select({
        item_id: itemsTable.item_id,
        item_state: itemsTable.item_state,
        updated_at: itemsTable.updated_at,
      })
      .from(itemsTable)
      .where(eq(itemsTable.created_by, canonical_user_id));
    expect(after_canonical.length).toBe(before_canonical.length);

    // Other user's item likewise untouched (full state equality check).
    const [after_other] = await db
      .select({
        item_id: itemsTable.item_id,
        item_state: itemsTable.item_state,
        updated_at: itemsTable.updated_at,
      })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, other_item_id))
      .limit(1);
    expect(after_other).toBeTruthy();
    expect(after_other.item_state).toEqual(before_other[0].item_state);
  });

  it('records compliance consent and promotes an adult profile to live', async () => {
    const email = `int_c_compliance_${randomUUID().slice(0, 6)}@a.test`;
    const fixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email,
        name: 'Compliance Adult',
        age: 25,
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    onboarded_user_ids.push(body.user_id);
    expect(body.consent_recorded).toBe(3);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].lifecycle_status).toBe('live');

    const rows = await db
      .select()
      .from(consentRecordTable)
      .where(eq(consentRecordTable.userId, body.user_id));
    const cats = rows.map((r) => r.consentCategory).sort();
    expect(cats).toEqual(['privacy', 'profile_creation', 'terms']);
    const profileRow = rows.find((r) => r.consentCategory === 'profile_creation');
    expect(profileRow?.source).toBe('profile');
    expect(profileRow?.metadata).toMatchObject({
      channel: 'voice',
      via: 'admin_participant',
    });
  });

  // Voice bot contract (ai-diffusion-dpg action_gateway.yaml, #1061): save_profile
  // posts this body, fetch_profile reads compliance user_terms/user_privacy/has_age
  // and items[lifecycle_status=live].profile_consent_accepted. The shapes stay;
  // the rows now carry the ledger's actor columns.
  it('voice contract: save_profile then fetch_profile keep their shapes; the ledger names the service and org', async () => {
    const phone = `+9198${String(randomInt(10_000_000, 99_999_999))}`;
    const headers = { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' };
    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers,
      payload: {
        name: 'Voice Caller',
        phone_number: phone,
        age: 25,
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const body = saved.json();
    onboarded_user_ids.push(body.user_id);
    expect(Object.keys(body).sort()).toEqual(
      expect.arrayContaining(['user_id', 'user_existed', 'consent_recorded', 'items']),
    );
    expect(body.consent_recorded).toBe(3);
    expect(body.items[0]).toMatchObject({ lifecycle_status: 'live' });

    const fetched = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(phone)}&network=${primary.network}`,
      headers,
    });
    expect(fetched.statusCode, fetched.body).toBe(200);
    const read = fetched.json();
    const compliance = Object.fromEntries(
      (read.compliance as Array<{ key: string; value: boolean }>).map((c) => [c.key, c.value]),
    );
    expect(compliance).toMatchObject({ user_terms: true, user_privacy: true, has_age: true });
    const live = (read.items as Array<{ lifecycle_status: string; profile_consent_accepted: boolean }>).filter(
      (i) => i.lifecycle_status === 'live',
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.profile_consent_accepted).toBe(true);

    const rows = await db.select().from(consentRecordTable).where(eq(consentRecordTable.userId, body.user_id));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({ decision: 'given', givenBy: 'self', onBehalfOrgId: ns.org_id, channel: 'voice' });
      // An x-api-key caller is its service account.
      expect(row.actorAccountId).toBe(svc_user_id);
    }

    // A withdrawal shows on the next fetch_profile, in the same shape.
    const { recordConsent } = await import('@/services/consent/ledger');
    const terms = rows.find((r) => r.consentCategory === 'terms');
    const profile = rows.find((r) => r.consentCategory === 'profile_creation');
    if (!terms || !profile) throw new Error('voice consent rows missing');
    const { id: _t, seq: _ts, createdAt: _tc, ...termsRow } = terms;
    const { id: _p, seq: _ps, createdAt: _pc, ...profileRow } = profile;
    await recordConsent(
      db,
      [
        { ...termsRow, decision: 'withdrawn' },
        { ...profileRow, decision: 'withdrawn' },
      ],
      { actor: `account:${body.user_id}`, channel: 'self' },
    );
    const after = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(phone)}&network=${primary.network}`,
      headers,
    });
    expect(after.statusCode, after.body).toBe(200);
    const afterRead = after.json();
    expect(Object.keys(afterRead).sort()).toEqual(Object.keys(read).sort());
    const afterCompliance = Object.fromEntries(
      (afterRead.compliance as Array<{ key: string; value: boolean }>).map((c) => [c.key, c.value]),
    );
    expect(afterCompliance).toMatchObject({ user_terms: false, user_privacy: true, has_age: true });
    expect(
      (afterRead.items as Array<{ item_id: string; profile_consent_accepted: boolean }>).find(
        (i) => i.item_id === profile.itemId,
      )?.profile_consent_accepted,
    ).toBe(false);

    // After the holder withdrew, an org's own write is refused until the holder gives it again.
    const orgWrite = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers,
      payload: { name: 'Voice Caller', phone_number: phone, compliance: [{ key: 'user_terms', value: true }, { key: 'user_privacy', value: true }], channel: 'bulk', network: primary.network },
    });
    expect(orgWrite.statusCode, orgWrite.body).toBe(422);
    expect(orgWrite.json()).toEqual({ error: 'CONSENT_REQUIRED', message: expect.any(String) });
    const orgItem = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers,
      payload: {
        name: 'Voice Caller',
        phone_number: phone,
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
      },
    });
    expect(orgItem.statusCode, orgItem.body).toBe(422);

    // A body that says channel 'voice' is not the voice bot: still refused.
    const voicePayload = {
      name: 'Voice Caller',
      phone_number: phone,
      compliance: [
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
      ],
      channel: 'voice',
      network: primary.network,
    };
    const claimed = await app.inject({ method: 'POST', url: '/api/v1/admin/participant', headers, payload: voicePayload });
    expect(claimed.statusCode, claimed.body).toBe(422);

    // The verified voice bot (VOICE_CLIENT_IDS) is the holder on their own
    // number: it gives it again, and voice keeps its shapes.
    authConfig.voice_client_ids.push(ns.slug);
    const again = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { ...headers, 'x-api-key': voice.raw_key },
      payload: {
        name: 'Voice Caller',
        phone_number: phone,
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_id: profile.itemId,
        item_state: generateMinimalItemState(primary.schema),
      },
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(Object.keys(again.json())).toEqual(
      expect.arrayContaining(['user_id', 'user_existed', 'consent_recorded', 'items']),
    );
    expect(again.json()).toMatchObject({ user_id: body.user_id, user_existed: true });
    const regiven = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(phone)}&network=${primary.network}`,
      headers,
    });
    const regivenCompliance = Object.fromEntries(
      (regiven.json().compliance as Array<{ key: string; value: boolean }>).map((c) => [c.key, c.value]),
    );
    expect(regivenCompliance).toMatchObject({ user_terms: true, user_privacy: true });
    authConfig.voice_client_ids.splice(0);
  });

  it("a voice bot saves a listing's consent again, then unpauses it (#1266)", async () => {
    const headers = { 'x-api-key': voice.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' };
    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: `/api/v1${url}`, headers, payload });
    const person = {
      name: 'Voice Caller',
      phone_number: `+9198${String(randomInt(10_000_000, 99_999_999))}`,
      channel: 'voice',
      network: primary.network,
    };
    const consentTo = (...keys: string[]) => keys.map((key) => ({ key, value: true }));
    authConfig.voice_client_ids.push(ns.slug);
    try {
      const saved = await post('/admin/participant', {
        ...person,
        age: 25,
        compliance: consentTo('user_terms', 'user_privacy', 'profile_creation'),
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
      });
      expect(saved.statusCode, saved.body).toBe(200);
      const { user_id, items: [item] } = saved.json();
      onboarded_user_ids.push(user_id);
      expect(item.lifecycle_status).toBe('live');
      const statusOf = async () => {
        const [row] = await db
          .select({ status: itemsTable.lifecycle_status })
          .from(itemsTable)
          .where(eq(itemsTable.item_id, item.item_id));
        return row?.status;
      };
      const unpause = () => post('/item/lifecycle', { item_id: item.item_id, action: 'unpause' });

      const { createConsentRecord } = await import('@/services/consent/create_consent_record');
      const withdrawn = await createConsentRecord(
        { network: primary.network, category: 'profile_creation', item_id: item.item_id, decision: 'withdrawn' },
        { caller: { kind: 'owner', account_id: user_id }, actor: `account:${user_id}`, guardianApproved: false, idempotencyKey: null, log: app.log },
      );
      expect(withdrawn).toMatchObject({ ok: true });
      expect(await statusOf()).toBe('paused');
      const refused = await unpause();
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json()).toMatchObject({ error: 'CONSENT_REQUIRED' });

      const again = await post('/admin/participant', {
        ...person,
        item_id: item.item_id,
        compliance: consentTo('profile_creation'),
      });
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json()).toMatchObject({ user_id, consent_recorded: 1 });
      expect(await statusOf()).toBe('paused');

      const resumed = await unpause();
      expect(resumed.statusCode, resumed.body).toBe(200);
      expect(resumed.json()).toEqual({ item_id: item.item_id, lifecycle_status: 'live' });
    } finally {
      authConfig.voice_client_ids.splice(0);
    }
  });

  it('strips the removed terms_accepted/privacy_accepted and records no consent (#692)', async () => {
    const email = `int_c_legacy_${randomUUID().slice(0, 6)}@a.test`;
    const fixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email,
        name: 'Legacy Booleans',
        channel: 'bulk',
        // Removed from the schema in #692; still sent here on purpose — a
        // legacy integrator must keep getting a 200, with no ledger row.
        terms_accepted: true,
        privacy_accepted: true,
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    onboarded_user_ids.push(body.user_id);
    expect(body.consent_recorded ?? 0).toBe(0);
    expect(body.items[0].lifecycle_status).toBe('draft');

    const rows = await db
      .select()
      .from(consentRecordTable)
      .where(eq(consentRecordTable.userId, body.user_id));
    expect(rows).toHaveLength(0);
  });

  it('does not record profile_creation without the terms+privacy prerequisite', async () => {
    const email = `int_c_prereq_${randomUUID().slice(0, 6)}@a.test`;
    const fixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email,
        name: 'Prereq Missing',
        age: 25,
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
        compliance: [{ key: 'profile_creation', value: true }],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    onboarded_user_ids.push(body.user_id);
    expect(body.consent_recorded ?? 0).toBe(0);
    expect(body.items[0].lifecycle_status).toBe('draft');

    const rows = await db
      .select()
      .from(consentRecordTable)
      .where(eq(consentRecordTable.userId, body.user_id));
    expect(rows).toHaveLength(0);
  });

  it('minor age (#331/#359) is rejected outright — 400 U18_NOT_ALLOWED, nothing created', async () => {
    // age:15 is unambiguously a minor (isMinor is age <= 18) regardless of the
    // served domain's guardian-gating — the U18 check runs before any DB
    // write and before the domain gate is even consulted.
    const email = `int_c_minor_${randomUUID().slice(0, 6)}@a.test`;
    const fixture = generateMinimalItemState(primary.schema);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email,
        name: 'Compliance Minor',
        age: 15,
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('U18_NOT_ALLOWED');

    // No user was created for this identity — the check runs before any write.
    expect(await store.findAccountByEmail(email)).toBeNull();
  });

  it('gated domain: user consent without age → 400 AGE_REQUIRED', async () => {
    const gated = guardianConsentRequired(
      await getNetworkConfigById(primary.network),
      primary.domain,
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email: `int_agereq_${randomUUID().slice(0, 6)}@a.test`,
        name: 'Age Required',
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    if (gated) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('AGE_REQUIRED');
    } else {
      // non-gated served domain: consent without age is allowed
      expect(res.statusCode).toBe(200);
      onboarded_user_ids.push(res.json().user_id);
    }
  });

  it('gated domain: explicit age:null must be treated as absent — 400 AGE_REQUIRED, never U18_NOT_ALLOWED', async () => {
    // Regression for the z.coerce bug: age:null used to coerce to 0, which
    // isMinor() treats as a minor, producing a false 400 U18_NOT_ALLOWED. With
    // age:null correctly treated as "not provided", a gated domain + full
    // consent + complete item_state but no age must fail with AGE_REQUIRED
    // (or succeed on a non-gated domain) — U18_NOT_ALLOWED must never fire.
    const gated = guardianConsentRequired(
      await getNetworkConfigById(primary.network),
      primary.domain,
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email: `int_agenull_${randomUUID().slice(0, 6)}@a.test`,
        name: 'Age Null',
        age: null,
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(res.json().error).not.toBe('U18_NOT_ALLOWED');
    if (gated) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('AGE_REQUIRED');
    } else {
      // non-gated served domain: consent without age is allowed
      expect(res.statusCode).toBe(200);
      onboarded_user_ids.push(res.json().user_id);
    }
  });

  it('gated domain: returning user with stored age may re-send the consent pair without age (no AGE_REQUIRED)', async () => {
    const email = `int_reage_${randomUUID().slice(0, 6)}@a.test`;
    // 1) create live with full consent + adult age on the (gated) primary domain
    const c = await app.inject({
      method: 'POST', url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Returning', channel: 'voice', age: 25,
        network: primary.network, domain: primary.domain, item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(c.statusCode).toBe(200);
    onboarded_user_ids.push(c.json().user_id);
    // 2) re-send the user pair WITHOUT age, no item → must NOT 400 AGE_REQUIRED
    const r = await app.inject({
      method: 'POST', url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Returning', channel: 'voice',
        network: primary.network, domain: primary.domain,
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
        ],
      },
    });
    expect(r.statusCode).toBe(200);
  });

  it('activates a gated draft by later supplying age via item_id', async () => {
    const email = `int_activate_${randomUUID().slice(0, 6)}@a.test`;
    // 1) create WITH consent but NO age on a gated domain → stays draft
    const gated = guardianConsentRequired(
      await getNetworkConfigById(primary.network),
      primary.domain,
    );
    if (!gated) return; // this scenario only applies on a gated served domain
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Activate Later', channel: 'voice',
        network: primary.network, domain: primary.domain, item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        // gated + consent + no age would 400 (AGE_REQUIRED); so create with NO
        // consent first (bulk-style draft), then add consent+age on activation.
      },
    });
    expect(createRes.statusCode).toBe(200);
    const created = createRes.json();
    onboarded_user_ids.push(created.user_id);
    const itemId = created.items[0].item_id as string;
    expect(created.items[0].lifecycle_status).toBe('draft');

    // 2) activate: item_id + full consent + adult age → live
    const actRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Activate Later', channel: 'voice',
        item_id: itemId, age: 25,
        network: primary.network, domain: primary.domain, item_type: primary.item_type,
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(actRes.statusCode).toBe(200);
    const activated = actRes.json();
    const row = activated.items.find((i: { item_id: string }) => i.item_id === itemId);
    expect(row.lifecycle_status).toBe('live');
  });

  it('gated domain: adding a NEW profile to an existing age-less user persists the age sent on that call and goes live (insert_item)', async () => {
    // Regression: the insert_item branch (existing user + item_state, no item_id)
    // used to drop body.age, so a new profile for a previously age-less user was
    // stuck draft (guardian gate fail-closes on unknown age) and GET has_age
    // stayed false even though the request supplied an adult age.
    const gated = guardianConsentRequired(
      await getNetworkConfigById(primary.network),
      primary.domain,
    );
    if (!gated) return; // the age gate only bites on a gated domain

    const email = `int_insertage_${randomUUID().slice(0, 6)}@a.test`;
    // 1) create the user with NO age and NO item (account-only, bulk-style).
    const c = await app.inject({
      method: 'POST', url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Insert Age', channel: 'voice',
        network: primary.network, domain: primary.domain,
      },
    });
    expect(c.statusCode).toBe(200);
    onboarded_user_ids.push(c.json().user_id);

    // 2) existing user + item_state + adult age + full consent, no item_id → insert_item.
    const r = await app.inject({
      method: 'POST', url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Insert Age', channel: 'voice', age: 25,
        network: primary.network, domain: primary.domain, item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.user_existed).toBe(true);
    expect(body.items.length).toBe(1);
    expect(body.items[0].lifecycle_status).toBe('live');

    // 3) GET confirms the age landed on the user record.
    const g = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(email)}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(g.statusCode).toBe(200);
    expect(g.json().compliance).toEqual(
      expect.arrayContaining([{ key: 'has_age', value: true }]),
    );
  });

  it('gated domain: minor + full consent + complete item_state → 400 U18_NOT_ALLOWED, no consent recorded, no item created', async () => {
    const gated = guardianConsentRequired(
      await getNetworkConfigById(primary.network),
      primary.domain,
    );
    if (!gated) return; // this scenario is specifically about the gated domain path

    const email = `int_u18gated_${randomUUID().slice(0, 6)}@a.test`;
    const fixture = generateMinimalItemState(primary.schema);

    const itemsBefore = await db
      .select({ item_id: itemsTable.item_id })
      .from(itemsTable)
      .where(eq(itemsTable.item_network, primary.network));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email,
        name: 'Gated Minor',
        age: 15,
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('U18_NOT_ALLOWED');

    // No user was created for this identity, so no consent_record row could
    // reference it either — confirm the identity never made it into the DB.
    const account = await store.findAccountByEmail(email);
    expect(account).toBeNull();
    const userRows = account ? [account] : [];

    // Guard inArray against an empty id list (drizzle can't build `IN ()`).
    const consentRows =
      userRows.length > 0
        ? await db
            .select()
            .from(consentRecordTable)
            .where(inArray(consentRecordTable.userId, userRows.map((r) => r.id)))
        : [];
    expect(consentRows).toHaveLength(0);

    // No item was created under this network as a side effect of the call.
    const itemsAfter = await db
      .select({ item_id: itemsTable.item_id })
      .from(itemsTable)
      .where(eq(itemsTable.item_network, primary.network));
    expect(itemsAfter.length).toBe(itemsBefore.length);
  });
});

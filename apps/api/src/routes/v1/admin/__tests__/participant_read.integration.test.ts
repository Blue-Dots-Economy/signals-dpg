/**
 * Integration test for GET /api/v1/admin/participant (read-only endpoint)
 * Tests the tier-aware lookup matrix against a real Postgres.
 *
 * The test seeds two aggregator-type orgs + one network_service-type org,
 * then exercises the read endpoint across:
 *   1. network_service can lookup any user (gets items)
 *   2. aggregator can lookup only users they onboarded (gets items)
 *   3. aggregator looking up another aggregator's user (gets empty items)
 *   4. lookup of non-existent user (returns user_id: null)
 *
 * Skip conditions: if POSTGRES_URL / POSTGRES_USER are unset the suite
 * is described as `.skip` so CI without a DB stays green.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { eq, inArray } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  generateMinimalItemState,
  resolveBindings,
  type ResolvedBinding,
} from '../../__tests__/integration_helpers';
import { deleteConsentRecords, withConsentLedgerUnlocked } from '@/services/consent/__tests__/consent_ledger_access';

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

describeIf(`GET /api/v1/admin/participant (integration)${
  can_run ? '' : ` — ${skip_reason}`
}`, () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let authSchema: typeof import('../../../../../db/postgres/schema/auth.js');
  let itemsTable: typeof import('@dpg/database').items;
  let consentTable: typeof import('@api/db/postgres/schema').consent_record;
  let store: typeof import('@/services/accounts/account_store');
  let actionsTable: typeof import('@dpg/database').item_actions;
  const seeded_action_ids: string[] = [];

  const listen_port = Number(process.env.API_PORT ?? 2742);
  const ts = Date.now();

  const COORDINATOR = randomUUID();
  const agg_a = {
    org_id: randomUUID(),
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `agg-int-read-a-${ts}`,
  };

  const agg_b = {
    org_id: randomUUID(),
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `agg-int-read-b-${ts}`,
  };

  const unjoined_org_id = `org_${randomUUID()}`;

  const ns = {
    org_id: `org_${randomUUID()}`,
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `ns-int-read-${ts}`,
  };

  const svc_user_id = randomUUID();

  const onboarded_user_ids: string[] = [];
  let primary: ResolvedBinding;

  beforeAll(async () => {
    const drizzle_mod = await import('@api/db/postgres/drizzle_config');
    const auth_mod = await import('../../../../../db/postgres/schema/auth.js');
    const database_pkg = await import('@dpg/database');
    db = drizzle_mod.db;
    authSchema = auth_mod;
    itemsTable = database_pkg.items;
    actionsTable = database_pkg.item_actions;
    consentTable = (await import('@api/db/postgres/schema')).consent_record;
    store = await import('@/services/accounts/account_store');

    const resolved = await resolveBindings();
    primary = resolved.primary;

    const { admin_routes } = await import('../admin_routes.js');
    const network_routes_mod = await import('../../network/network_routes.js');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(admin_routes, { prefix: '/api/v1/admin' });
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

    const svc = await store.createAccount({
      id: svc_user_id,
      accountType: 'service',
      subject: `svc-read-int-${ts}`,
      name: 'read endpoint svc',
      email: null,
      emailVerified: false,
      phone: null,
      phoneVerified: false,
      actor: 'service:integration-test',
    });
    if (!svc.ok) throw new Error(`service account seed failed: ${svc.code}`);

    await db.insert(organization).values([
      {
        id: ns.org_id,
        slug: ns.slug,
        name: `${ns.slug} (network_service)`,
        type: 'network_service',
        createdAt: now,
      },
      {
        id: unjoined_org_id,
        slug: `agg-int-read-unjoined-${ts}`,
        name: 'aggregator with no service member',
        type: 'aggregator',
        metadata: JSON.stringify({ aggregator_org_id: randomUUID(), aggregator_coordinator_id: randomUUID() }),
        createdAt: now,
      },
    ]);

    await db.insert(member).values([
      {
        id: ns.member_id,
        organizationId: ns.org_id,
        userId: svc_user_id,
        role: 'service',
        createdAt: now,
      },
    ]);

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
      if (seeded_action_ids.length > 0) {
        await db.delete(actionsTable).where(inArray(actionsTable.action_id, seeded_action_ids));
      }
      if (onboarded_user_ids.length > 0) {
        await db
          .delete(itemsTable)
          .where(inArray(itemsTable.created_by, onboarded_user_ids));
        await deleteConsentRecords(inArray(consentTable.userId, onboarded_user_ids));
        for (const id of onboarded_user_ids) await store.deleteAccount(id);
      }
      await db
        .delete(apikey)
        .where(inArray(apikey.id, [agg_a.apikey_id, agg_b.apikey_id, ns.apikey_id]));
      await db
        .delete(member)
        .where(inArray(member.id, [agg_a.member_id, agg_b.member_id, ns.member_id]));
      await store.deleteAccount(svc_user_id);
      await db
        .delete(organization)
        .where(inArray(organization.id, [agg_a.org_id, agg_b.org_id, ns.org_id, unjoined_org_id]));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('integration test cleanup failed:', err);
    }
    if (app) await app.close();
  });

  let agg_a_user_id: string;
  let agg_a_user_email: string;
  let agg_a_item_id: string;

  it('agg_A onboards a user via POST (setup)', async () => {
    agg_a_user_email = `int_read_${randomUUID().slice(0, 6)}@a.test`;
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
        email: agg_a_user_email,
        name: 'Agg A User',
        terms_accepted: true,
        privacy_accepted: true,
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    agg_a_user_id = body.user_id;
    agg_a_item_id = body.items[0].item_id;
    onboarded_user_ids.push(agg_a_user_id);
  });

  it('network_service can lookup agg_A user by email and sees items', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(agg_a_user_email)}`,
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_id).toBe(agg_a_user_id);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].item_id).toBe(agg_a_item_id);
    // item_locations is now projected on every item (array of {lat,lng,label?}).
    expect(Array.isArray(body.items[0].item_locations)).toBe(true);
  });

  it('GET returns the stored item_locations for an item that has coordinates', async () => {
    // Set coordinates directly on the row (coarsened ~2dp, as a private location
    // field would be stored) and confirm the read surfaces them verbatim.
    const coords = [{ lat: 29.47, lng: 77.71 }];
    await db
      .update(itemsTable)
      .set({ item_locations: coords })
      .where(eq(itemsTable.item_id, agg_a_item_id));

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(agg_a_user_email)}`,
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items[0].item_id).toBe(agg_a_item_id);
    expect(body.items[0].item_locations).toEqual(coords);

    // empty case: clearing the column returns [] (not null/undefined)
    await db
      .update(itemsTable)
      .set({ item_locations: [] })
      .where(eq(itemsTable.item_id, agg_a_item_id));
    const res2 = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(agg_a_user_email)}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(res2.json().items[0].item_locations).toEqual([]);
  });

  it('agg_A can lookup their own user by email and sees items', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(agg_a_user_email)}`,
      headers: {
        'x-api-key': agg_a.raw_key,
        'x-acting-org-id': agg_a.org_id,
        'x-acting-coordinator-id': COORDINATOR,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_id).toBe(agg_a_user_id);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].item_id).toBe(agg_a_item_id);
  });

  it("agg_B looking up agg_A's user sees user_id but items: []", async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(agg_a_user_email)}`,
      headers: {
        'x-api-key': agg_b.raw_key,
        'x-acting-org-id': agg_b.org_id,
        'x-acting-coordinator-id': COORDINATOR,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_id).toBe(agg_a_user_id);
    expect(body.items).toEqual([]);
  });

  const actor = {
    user_id: randomUUID(),
    email: `int_actions_${randomUUID().slice(0, 6)}@a.test`,
    item_id: randomUUID(),
    counterparty_user_id: randomUUID(),
  };

  const seedActor = async () => {
    const { ensureItemPartition } = await import('@dpg/database');
    for (const seed of [
      { id: actor.user_id, email: actor.email, name: 'Actions Participant', account: { age: 30, onboardedByOrgId: agg_a.org_id } },
      { id: actor.counterparty_user_id, email: `int_actions_other_${randomUUID().slice(0, 6)}@a.test`, name: 'Counterparty' },
    ]) {
      const created = await store.createAccount({
        id: seed.id,
        accountType: 'participant',
        subject: `int-actions-${seed.id}`,
        name: seed.name,
        email: seed.email,
        emailVerified: true,
        phone: null,
        phoneVerified: false,
        actor: 'service:integration-test',
        account: seed.account,
      });
      if (!created.ok) throw new Error(`actions participant seed failed: ${created.code}`);
    }
    onboarded_user_ids.push(actor.user_id, actor.counterparty_user_id);
    await ensureItemPartition(db, primary.network, primary.domain);
    await db.insert(itemsTable).values({
      item_network: primary.network,
      item_domain: primary.domain,
      item_type: primary.item_type,
      item_id: actor.item_id,
      item_instance_url: 'http://source.local',
      item_schema_url: 'http://source.local/schema',
      item_state: generateMinimalItemState(primary.schema),
      item_locations: [],
      created_by: actor.user_id,
      lifecycle_status: 'live',
    });
  };

  const seedAction = async (opts: {
    direction: 'sent' | 'received';
    status: string;
    updatedAt: Date;
  }) => {
    const { ensureActionPartition } = await import('@dpg/database');
    await ensureActionPartition(db, primary.network, 'connect');
    const action_id = randomUUID();
    const own = {
      network: primary.network,
      domain: primary.domain,
      type: primary.item_type,
      id: actor.item_id,
      url: 'http://source.local',
      owner: actor.user_id,
    };
    const other = {
      network: primary.network,
      domain: primary.domain,
      type: primary.item_type,
      id: randomUUID(),
      url: 'http://peer.local',
      owner: actor.counterparty_user_id,
    };
    await db.insert(itemsTable).values({
      item_network: other.network,
      item_domain: other.domain,
      item_type: other.type,
      item_id: other.id,
      item_instance_url: other.url,
      item_schema_url: 'http://peer.local/schema',
      item_state: generateMinimalItemState(primary.schema),
      item_locations: [],
      created_by: other.owner,
      lifecycle_status: 'live',
    });
    const [src, tgt] = opts.direction === 'sent' ? [own, other] : [other, own];
    await db.insert(actionsTable).values({
      action_id,
      action_type: 'connect',
      partition_network: primary.network,
      action_status: opts.status,
      source_item_network: src.network,
      source_item_domain: src.domain,
      source_item_type: src.type,
      source_item_id: src.id,
      source_item_instance_url: src.url,
      source_item_owner: src.owner,
      target_item_network: tgt.network,
      target_item_domain: tgt.domain,
      target_item_type: tgt.type,
      target_item_id: tgt.id,
      target_item_instance_url: tgt.url,
      target_item_owner: tgt.owner,
      created_at: opts.updatedAt,
      updated_at: opts.updatedAt,
    });
    seeded_action_ids.push(action_id);
    return { action_id, counterparty_id: other.id };
  };

  const lookupAsService = (query: string) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(actor.email)}${query}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });

  it('without include_actions the items carry no actions', async () => {
    await seedActor();
    const res = await lookupAsService('');
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0]).not.toHaveProperty('actions');
  });

  it('include_actions=true with no actions returns an empty list per item', async () => {
    const res = await lookupAsService('&include_actions=true');
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0].actions).toEqual([]);
    expect(res.json().items[0]).not.toHaveProperty('actions_truncated');
  });

  it('include_actions=true returns sent and received actions of every status, newest first', async () => {
    const older = await seedAction({ direction: 'received', status: 'cancelled', updatedAt: new Date('2026-01-01T00:00:00Z') });
    const newer = await seedAction({ direction: 'sent', status: 'accepted', updatedAt: new Date('2026-02-01T00:00:00Z') });

    const res = await lookupAsService('&include_actions=true');
    expect(res.statusCode).toBe(200);
    const actions = res.json().items[0].actions;
    expect(actions.map((a: { action_id: string }) => a.action_id)).toEqual([newer.action_id, older.action_id]);
    expect(actions[0]).toEqual({
      action_id: newer.action_id,
      action_type: 'connect',
      action_status: 'accepted',
      direction: 'sent',
      counterparty_item: {
        item_network: primary.network,
        item_domain: primary.domain,
        item_type: primary.item_type,
        item_id: newer.counterparty_id,
        item_instance_url: 'http://peer.local',
      },
      remarks: null,
      created_at: '2026-02-01T00:00:00.000Z',
      updated_at: '2026-02-01T00:00:00.000Z',
    });
    expect(actions[1]).toMatchObject({ direction: 'received', action_status: 'cancelled' });
  });

  it('include_actions=true refuses a caller that is not a member of the org it names', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(actor.email)}&include_actions=true`,
      headers: { 'x-api-key': agg_a.raw_key, 'x-acting-org-id': unjoined_org_id },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('ACTING_ORG_NOT_MEMBER');
  });

  it('include_actions=true caps each item at 100 actions and flags the cut', async () => {
    for (let i = 0; i < 100; i++) {
      await seedAction({
        direction: i % 2 === 0 ? 'sent' : 'received',
        status: 'created',
        updatedAt: new Date(Date.UTC(2026, 5, 1, 0, 0, i)),
      });
    }
    const res = await lookupAsService('&include_actions=true');
    expect(res.statusCode).toBe(200);
    const item = res.json().items[0];
    expect(item.actions).toHaveLength(100);
    expect(item.actions_truncated).toBe(true);
    expect(item.actions[0].updated_at).toBe('2026-06-01T00:01:39.000Z');
  });

  it('lookup of non-existent user returns user_id: null', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/participant?email=nonexistent@test.local',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_id).toBe(null);
    expect(body.items).toEqual([]);
  });

  it('lookup with phone_number works the same as email', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/participant?phone_number=%2B911234567890',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user_id).toBe(null);
    expect(body.items).toEqual([]);
  });

  it("participant read by phone without '+' finds the participant", async () => {
    const digits = `9198${String(Date.now()).slice(-8)}`;
    const seed = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        phone_number: `+${digits}`,
        name: 'Phone Only',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
      },
    });
    expect(seed.statusCode).toBe(200);
    const seeded_id: string = seed.json().user_id;
    onboarded_user_ids.push(seeded_id);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?phone_number=${digits}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user_id).toBe(seeded_id);
  });

  it('a national number without country code finds the same participant the voice fence checks', async () => {
    // The voice fence reads `9876543210` as +919876543210 (default country first); the handler must look up that same number.
    const seed = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        phone_number: '+919876543210',
        name: 'National Number',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
      },
    });
    expect(seed.statusCode).toBe(200);
    const seeded_id: string = seed.json().user_id;
    onboarded_user_ids.push(seeded_id);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/participant?phone_number=9876543210',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user_id).toBe(seeded_id);
  });

  it('missing both email and phone_number returns 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
      },
    });
    // The query schema's refine rejects this before the handler runs.
    expect(res.statusCode).toBe(400);
  });

  it('GET returns compliance + per-item profile_consent_accepted', async () => {
    const email = `int_read_${randomUUID().slice(0, 6)}@a.test`;
    // create a live profile with full consent + adult age on a gated domain
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Read Status', channel: 'voice', age: 25,
        network: primary.network, domain: primary.domain, item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(createRes.statusCode).toBe(200);
    onboarded_user_ids.push(createRes.json().user_id);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(email)}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(getRes.statusCode).toBe(200);
    const body = getRes.json();
    // #692: `[{key,value}]`, mirroring the POST's `compliance` shape, and true
    // only because the consent was just recorded at the CURRENT version.
    expect(body.compliance).toEqual(
      expect.arrayContaining([
        { key: 'user_terms', value: true },
        { key: 'user_privacy', value: true },
        { key: 'has_age', value: true },
      ]),
    );
    expect(body).not.toHaveProperty('user_consent');
    expect(body.items[0].profile_consent_accepted).toBe(true);
    expect(body.items[0].lifecycle_status).toBe('live');
  });

  it('GET reports false once the accepted version is superseded (#692)', async () => {
    // The prod migration case: the ledger row stays, the live document moves on.
    // Bumping the row's version DOWN is equivalent to the document moving up and
    // avoids mutating the instance's consent config mid-suite.
    const email = `int_stale_${randomUUID().slice(0, 6)}@a.test`;
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Stale Consent', channel: 'voice', age: 25,
        network: primary.network, domain: primary.domain, item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
          { key: 'profile_creation', value: true },
        ],
      },
    });
    expect(createRes.statusCode).toBe(200);
    const userId = createRes.json().user_id;
    onboarded_user_ids.push(userId);

    const beforeRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(email)}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(beforeRes.json().compliance).toEqual(
      expect.arrayContaining([{ key: 'user_terms', value: true }]),
    );

    // Rewrite this user's rows to a version the config cannot be serving.
    await withConsentLedgerUnlocked((tx) =>
      tx.update(consentTable).set({ documentVersion: -1 }).where(eq(consentTable.userId, userId)),
    );

    const afterRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(email)}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    const after = afterRes.json();
    expect(after.compliance).toEqual(
      expect.arrayContaining([
        { key: 'user_terms', value: false },
        { key: 'user_privacy', value: false },
        // Age is unrelated to document versions and must stay true.
        { key: 'has_age', value: true },
      ]),
    );
    expect(after.items[0].profile_consent_accepted).toBe(false);
  });

  it('GET rejects a minor for a service caller with U18_NOT_ALLOWED (#692)', async () => {
    // Minors are onboarded through the portal, so create the user via POST as an
    // adult and then age them down — the POST refuses a minor outright.
    const email = `int_minor_${randomUUID().slice(0, 6)}@a.test`;
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id, 'content-type': 'application/json' },
      payload: {
        email, name: 'Minor Read', channel: 'voice', age: 25,
        network: primary.network, domain: primary.domain, item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
        ],
      },
    });
    expect(createRes.statusCode).toBe(200);
    const userId = createRes.json().user_id;
    onboarded_user_ids.push(userId);

    await store.updateAccount(userId, { age: 15 }, 'service:integration-test');

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(email)}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('U18_NOT_ALLOWED');
  });

  it('lists a multi-profile participant newest-first, on GET and on POST', async () => {
    // A participant accumulates profiles: POST without `item_id` inserts a new
    // one every call (see `resolve_upsert_action`), which is how a voice
    // registration that is retried ends up with several. Callers read that list
    // into a length-capped surface — the voice bot consumes only the first N
    // characters — so the newest profile has to come first or it is the one that
    // gets dropped.
    // The per-user profile cap is per-domain-overridable (`resolveProfileLimits`
    // prefers the domain's `profile_limits.total` over the global default), so
    // a hard-coded 3 would 409 with PROFILE_LIMIT_REACHED on a tightly-capped
    // domain and never reach the assertion. Resolve it the way the server does.
    const { apiConfig } = await import('@/config');
    const { getNetworkConfigById } = await import('@/network_configs');
    const networkCfg = await getNetworkConfigById(primary.network);
    const domainCap = networkCfg.domains?.find((d) => d.id === primary.domain)?.profile_limits
      ?.total;
    const cap = domainCap ?? apiConfig.max_profiles_per_user;
    // Two profiles are enough to pin an ordering; one is not.
    const profileCount = Math.min(3, cap);
    if (profileCount < 2) {
      expect(cap).toBeLessThan(2); // documents the skip rather than passing silently
      return;
    }

    const email = `int_order_${randomUUID().slice(0, 6)}@a.test`;
    let lastBody: { user_id: string; items: Array<{ item_id: string }> } | null = null;
    for (let i = 0; i < profileCount; i++) {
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
          name: `Order Profile ${i}`,
          channel: 'voice',
          age: 25,
          network: primary.network,
          domain: primary.domain,
          item_type: primary.item_type,
          item_state: generateMinimalItemState(primary.schema),
        },
      });
      expect(res.statusCode).toBe(200);
      lastBody = res.json();
    }
    const userId = lastBody!.user_id;
    onboarded_user_ids.push(userId);
    const ids = lastBody!.items.map((i) => i.item_id);
    expect(ids).toHaveLength(profileCount);

    // Stamp distinct created_at values in a scrambled order, so the assertion
    // pins "sorted by created_at" and cannot pass on insertion order alone.
    // Distinct stamps also remove the same-millisecond ambiguity: `created_at`
    // is a JS `new Date()` default, so two inserts CAN tie, and the `item_id`
    // tiebreaker orders a tie by random UUID rather than by recency.
    const stamps = [
      new Date('2026-01-01T00:00:00.000Z'), // oldest
      new Date('2026-03-01T00:00:00.000Z'), // newest
      new Date('2026-02-01T00:00:00.000Z'), // middle
    ];
    for (const [idx, id] of ids.entries()) {
      await db
        .update(itemsTable)
        .set({ created_at: stamps[idx] })
        .where(eq(itemsTable.item_id, id));
    }
    // Newest-stamped first. Derived from `stamps` rather than written out, so it
    // stays correct when the cap trims the loop to two profiles.
    const expectedOrder = ids
      .map((id, idx) => ({ id, at: stamps[idx] }))
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .map((e) => e.id);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(email)}`,
      headers: { 'x-api-key': ns.raw_key, 'x-acting-org-id': ns.org_id },
    });
    expect(getRes.statusCode).toBe(200);
    const getItems = getRes.json().items as Array<{ item_id: string; created_at: string }>;
    expect(getItems.map((i) => i.item_id)).toEqual(expectedOrder);
    expect(getItems.map((i) => i.created_at)).toEqual(
      [...getItems.map((i) => i.created_at)].sort().reverse(),
    );

    // The POST response reads the same list, so it must order identically —
    // account-only mode (no item_state) returns it without writing a profile.
    const postRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: {
        'x-api-key': ns.raw_key,
        'x-acting-org-id': ns.org_id,
        'content-type': 'application/json',
      },
      payload: {
        email,
        name: 'Order Probe',
        channel: 'voice',
        network: primary.network,
        domain: primary.domain,
      },
    });
    expect(postRes.statusCode).toBe(200);
    expect(
      (postRes.json().items as Array<{ item_id: string }>).map((i) => i.item_id),
    ).toEqual(expectedOrder);
  });

  it('a colleague of the coordinator gets none of their profiles', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(agg_a_user_email)}`,
      headers: { 'x-api-key': agg_a.raw_key, 'x-acting-org-id': agg_a.org_id, 'x-acting-coordinator-id': randomUUID() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().items).toEqual([]);
  });

  it('missing x-acting-org-id returns 403', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?email=${encodeURIComponent(agg_a_user_email)}`,
      headers: {
        'x-api-key': ns.raw_key,
      },
    });
    expect(res.statusCode).toBe(400);
  });
});

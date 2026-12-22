/**
 * Integration test for POST /api/v1/admin/participant/decrypt against a real
 * Postgres. Seeds two aggregator orgs + one network_service org and an
 * onboarded user with one item carrying masked public state + an encrypted
 * private blob. The item is deliberately given NO item_metrics row — ownership
 * is keyed on user.onboarded_by_org_id, so the export must work without the
 * lazily-materialized metrics cache. Verifies:
 *   1. aggregator A decrypts its own item (cleartext private fields) — with no
 *      item_metrics row present (proves the metrics cache is not required)
 *   2. aggregator B gets the same item in `skipped` (not owned)
 *   3. network_service decrypts any item
 *   4. unknown item_id → skipped; invariant profiles+skipped == requested
 *   5. user_id mode returns A's items for A, empty for B
 *   6. a corrupt private blob is skipped, not 500 — the batch survives
 *   7. the contact block falls back to the creator's account contact
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { eq, inArray, sql as rawSql } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { encryptPiiBlob, getPiiKey } from '@dpg/auth';
import { resolveBindings, generateMinimalItemState, type ResolvedBinding } from '../../__tests__/integration_helpers';

// Keycloak is outside this suite: the realm identity is stubbed so onboarding
// reaches the database.
vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const can_run = Boolean(pg_url);
const describeIf = can_run ? describe : describe.skip;
const hash_key = (raw: string) => createHash('sha256').update(raw).digest('base64url');

describeIf('POST /api/v1/admin/participant/decrypt (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let authSchema: typeof import('../../../../../db/postgres/schema/auth.js');
  let itemsTable: typeof import('@dpg/database').items;
  let store: typeof import('@/services/accounts/account_store');

  const listen_port = Number(process.env.API_PORT ?? 2742);
  const ts = Date.now();
  const svc_user_id = randomUUID();

  const mk = (label: string) => ({
    org_id: `org_${randomUUID()}`,
    apikey_id: `key_${randomUUID()}`,
    member_id: `mem_${randomUUID()}`,
    raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
    slug: `decrypt-int-${label}-${ts}`,
  });
  const agg_a = mk('a');
  const agg_b = mk('b');
  const ns = mk('ns');

  let primary: ResolvedBinding;
  let participant_user_id = '';
  let item_id = '';
  const extra_user_ids: string[] = [];
  const extra_item_ids: string[] = [];

  beforeAll(async () => {
    const drizzle_mod = await import('@api/db/postgres/drizzle_config');
    authSchema = await import('../../../../../db/postgres/schema/auth.js');
    itemsTable = (await import('@dpg/database')).items;
    store = await import('@/services/accounts/account_store');
    db = drizzle_mod.db;

    primary = (await resolveBindings()).primary;

    const { admin_routes } = await import('../admin_routes.js');
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(admin_routes, { prefix: '/api/v1/admin' });
    await app.listen({ port: listen_port, host: '127.0.0.1' });

    const { organization, member, apikey } = authSchema;
    const now = new Date();

    const svc = await store.createAccount({
      id: svc_user_id, accountType: 'service', subject: `svc-decrypt-int-${ts}`, name: 'decrypt svc',
      email: null, emailVerified: false, phone: null, phoneVerified: false, actor: 'service:integration-test',
    });
    if (!svc.ok) throw new Error(`service account seed failed: ${svc.code}`);
    // Decrypt refuses an aggregator that declares no domains.
    const aggMetadata = JSON.stringify({ domains: [primary.domain] });
    await db.insert(organization).values([
      { id: agg_a.org_id, slug: agg_a.slug, name: agg_a.slug, type: 'aggregator', metadata: aggMetadata, createdAt: now },
      { id: agg_b.org_id, slug: agg_b.slug, name: agg_b.slug, type: 'aggregator', metadata: aggMetadata, createdAt: now },
      { id: ns.org_id, slug: ns.slug, name: ns.slug, type: 'network_service', createdAt: now },
    ]);
    await db.insert(member).values([agg_a, agg_b, ns].map((v) => ({
      id: v.member_id, organizationId: v.org_id, userId: svc_user_id, role: 'service', createdAt: now,
    })));
    for (const v of [agg_a, agg_b, ns]) {
      await db.insert(apikey).values({
        id: v.apikey_id, name: v.slug, key: hash_key(v.raw_key), userId: svc_user_id,
        referenceId: svc_user_id, configId: 'default', start: v.raw_key.slice(0, 6),
        prefix: 'sk_signals_', enabled: true, rateLimitEnabled: false, createdAt: now, updatedAt: now,
      });
    }

    // Onboard a participant via the real POST route (agg A) so the item row is
    // created with every required column. onboard sets user.onboarded_by_org_id
    // to the acting org — that is the ownership signal the endpoint scopes on.
    const fixture = generateMinimalItemState(primary.schema);
    const onboardRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': agg_a.raw_key, 'x-acting-org-id': agg_a.org_id, 'content-type': 'application/json' },
      payload: {
        email: `participant-${ts}@a.test`,
        name: 'Velu Murugan',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: fixture,
      },
    });
    if (onboardRes.statusCode !== 200) {
      throw new Error(`onboard setup failed: ${onboardRes.statusCode} ${onboardRes.body}`);
    }
    const onboardBody = onboardRes.json();
    participant_user_id = onboardBody.user_id;
    item_id = onboardBody.items[0].item_id;

    // Overwrite the item with a known masked public state + encrypted private
    // blob so the decrypt assertions are deterministic regardless of which
    // fields the network schema marks private.
    const privateFields = { name: 'Velu Murugan', phone: '+919876801011' };
    await db
      .update(itemsTable)
      .set({
        item_state: { name: 'V***' },
        item_private_state: encryptPiiBlob(JSON.stringify(privateFields), getPiiKey()),
      })
      .where(eq(itemsTable.item_id, item_id));

    // NB: we deliberately do NOT create an item_metrics row. Ownership is keyed
    // on user.onboarded_by_org_id, so the export must succeed without the lazy
    // metrics cache — these tests would fail if scoping still inner-joined it.
  });

  afterAll(async () => {
    const { organization, member, apikey } = authSchema;
    try {
      await db.delete(itemsTable).where(inArray(itemsTable.item_id, [item_id, ...extra_item_ids]));
      for (const id of [participant_user_id, ...extra_user_ids, svc_user_id]) await store.deleteAccount(id);
      await db.delete(apikey).where(inArray(apikey.id, [agg_a.apikey_id, agg_b.apikey_id, ns.apikey_id]));
      await db.delete(member).where(inArray(member.id, [agg_a.member_id, agg_b.member_id, ns.member_id]));
      await db.delete(organization).where(inArray(organization.id, [agg_a.org_id, agg_b.org_id, ns.org_id]));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('cleanup failed:', err);
    }
    if (app) await app.close();
  });

  const post = (v: typeof agg_a, payload: unknown) =>
    app.inject({
      method: 'POST', url: '/api/v1/admin/participant/decrypt',
      headers: { 'x-api-key': v.raw_key, 'x-acting-org-id': v.org_id, 'content-type': 'application/json' },
      payload: payload as Record<string, unknown>,
    });

  it('aggregator A decrypts its own item (cleartext private fields)', async () => {
    const res = await post(agg_a, { item_ids: [item_id] });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.profiles).toHaveLength(1);
    expect(body.profiles[0].item_id).toBe(item_id);
    expect(body.profiles[0].item_state.name).toBe('Velu Murugan');
    expect(body.profiles[0].item_state.phone).toBe('+919876801011');
    expect(body.skipped).toEqual([]);
  });

  it('aggregator B gets the item in skipped (not owned)', async () => {
    const res = await post(agg_b, { item_ids: [item_id] });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.profiles).toEqual([]);
    expect(body.skipped).toEqual([item_id]);
  });

  it('network_service decrypts any item', async () => {
    const res = await post(ns, { item_ids: [item_id] });
    expect(res.statusCode).toBe(200);
    expect(res.json().profiles[0].item_state.name).toBe('Velu Murugan');
  });

  it('unknown id is skipped; profiles + skipped == requested', async () => {
    const ghost = randomUUID();
    const res = await post(agg_a, { item_ids: [item_id, ghost] });
    const body = res.json();
    expect(body.profiles).toHaveLength(1);
    expect(body.skipped).toEqual([ghost]);
    expect(body.profiles.length + body.skipped.length).toBe(2);
  });

  it('user_id mode returns A items for A, empty for B', async () => {
    const a = (await post(agg_a, { user_id: participant_user_id })).json();
    expect(a.profiles).toHaveLength(1);
    expect(a.profiles[0].item_state.name).toBe('Velu Murugan');
    const b = (await post(agg_b, { user_id: participant_user_id })).json();
    expect(b.profiles).toEqual([]);
  });

  it('a corrupt private blob is skipped, not 500 — the batch survives', async () => {
    // Corrupt the encrypted blob so decryption throws for this row.
    await db
      .update(itemsTable)
      .set({ item_private_state: 'v1:not-valid-base64-$$$' })
      .where(eq(itemsTable.item_id, item_id));
    try {
      const res = await post(agg_a, { item_ids: [item_id] });
      // The whole batch must not 500 on one bad row.
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.profiles).toEqual([]);
      expect(body.skipped).toEqual([item_id]);
    } finally {
      // Restore the valid blob so test ordering stays independent.
      await db
        .update(itemsTable)
        .set({
          item_private_state: encryptPiiBlob(
            JSON.stringify({ name: 'Velu Murugan', phone: '+919876801011' }),
            getPiiKey(),
          ),
        })
        .where(eq(itemsTable.item_id, item_id));
    }
  });

  it("decrypt returns the creator's name, email and phone from the new tables", async () => {
    const email = `contact-${ts}@a.test`;
    const phone = `+9197${String(ts).slice(-8)}`;
    const onboard = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': agg_a.raw_key, 'x-acting-org-id': agg_a.org_id, 'content-type': 'application/json' },
      payload: {
        email,
        phone_number: phone,
        name: 'Kavya Iyer',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_state: generateMinimalItemState(primary.schema),
      },
    });
    expect(onboard.statusCode).toBe(200);
    const body = onboard.json();
    extra_user_ids.push(body.user_id);
    const contactItemId: string = body.items[0].item_id;
    extra_item_ids.push(contactItemId);
    // No contact values on the profile itself, so every value comes from the account.
    await db
      .update(itemsTable)
      .set({ item_state: {}, item_private_state: encryptPiiBlob(JSON.stringify({}), getPiiKey()) })
      .where(eq(itemsTable.item_id, contactItemId));

    const res = await post(agg_a, { item_ids: [contactItemId], contact: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().profiles[0].contact).toEqual({
      name: { value: 'Kavya Iyer', source: 'user' },
      email: { value: email, source: 'user' },
      phone: { value: phone, source: 'user' },
    });
  });

  // #1048: access follows the profile's custodian, not the account's onboarding org.
  it('after a custodian move, decrypt and participant read follow the new custodian', async () => {
    const { moveCustodian } = await import('@/services/items/move_custodian');
    const key = { item_network: primary.network, item_domain: primary.domain, item_type: primary.item_type, item_id };
    const read = (v: typeof agg_a) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/admin/participant?email=${encodeURIComponent(`participant-${ts}@a.test`)}`,
        headers: { 'x-api-key': v.raw_key, 'x-acting-org-id': v.org_id },
      });

    expect(await moveCustodian({ ...key, to_org_id: agg_b.org_id }, 'account:test')).toMatchObject({ kind: 'moved' });
    try {
      const a = (await post(agg_a, { item_ids: [item_id] })).json();
      expect(a.profiles).toEqual([]);
      expect(a.skipped).toEqual([item_id]);
      expect((await post(agg_a, { user_id: participant_user_id })).json().profiles).toEqual([]);

      const b = (await post(agg_b, { item_ids: [item_id] })).json();
      expect(b.profiles[0].item_state.name).toBe('Velu Murugan');
      expect((await post(agg_b, { user_id: participant_user_id })).json().profiles).toHaveLength(1);

      // A still onboarded the account, so it sees the person but no longer this profile.
      const readA = await read(agg_a);
      expect(readA.statusCode).toBe(200);
      expect(readA.json().items).toEqual([]);
      const readB = await read(agg_b);
      expect(readB.statusCode).toBe(200);
      expect(readB.json().items.map((i: { item_id: string }) => i.item_id)).toEqual([item_id]);
    } finally {
      await moveCustodian({ ...key, to_org_id: agg_a.org_id }, 'account:test');
    }
  });

  // #1048 I-2: an update of a profile is authorised by that profile's custodian.
  it('after a custodian move, the new custodian can update the profile and the old org is refused', async () => {
    const { moveCustodian } = await import('@/services/items/move_custodian');
    const key = { item_network: primary.network, item_domain: primary.domain, item_type: primary.item_type, item_id };
    const update = (v: typeof agg_a) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: { 'x-api-key': v.raw_key, 'x-acting-org-id': v.org_id, 'content-type': 'application/json' },
        payload: {
          email: `participant-${ts}@a.test`,
          name: 'Velu Murugan',
          channel: 'bulk',
          network: primary.network,
          domain: primary.domain,
          item_type: primary.item_type,
          item_id,
        },
      });

    expect(await moveCustodian({ ...key, to_org_id: agg_b.org_id }, 'account:test')).toMatchObject({ kind: 'moved' });
    try {
      const byB = await update(agg_b);
      expect(byB.statusCode).toBe(200);
      expect(byB.json().owned_elsewhere).not.toBe(true);
      expect(byB.json().items.map((i: { item_id: string }) => i.item_id)).toEqual([item_id]);

      const byA = await update(agg_a);
      expect(byA.statusCode).toBe(403);
      expect(byA.json().error).toBe('ITEM_NOT_OWNED_BY_USER');
    } finally {
      await moveCustodian({ ...key, to_org_id: agg_a.org_id }, 'account:test');
    }
  });

  // #1048 N-1: a custodian that did not onboard the account may change the held
  // profile only, never account-level state (age, user-level consent).
  describe('custodian that is not the onboarding org', () => {
    const update = (v: typeof agg_a, extra: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/admin/participant',
        headers: { 'x-api-key': v.raw_key, 'x-acting-org-id': v.org_id, 'content-type': 'application/json' },
        payload: {
          email: `participant-${ts}@a.test`,
          name: 'Velu Murugan',
          channel: 'bulk',
          network: primary.network,
          domain: primary.domain,
          item_type: primary.item_type,
          item_id,
          ...extra,
        },
      });
    const key = () => ({ item_network: primary.network, item_domain: primary.domain, item_type: primary.item_type, item_id });

    let otherDraft = '';
    const consentCount = async () => {
      const r = await db.execute<{ n: number }>(
        rawSql`SELECT COUNT(*)::int AS n FROM consent_record WHERE user_id = ${participant_user_id}`,
      );
      return r.rows[0]?.n ?? -1;
    };
    const statusOf = async (id: string) => {
      const r = await db.execute<{ s: string }>(rawSql`SELECT lifecycle_status AS s FROM items WHERE item_id = ${id}`);
      return r.rows[0]?.s;
    };

    beforeAll(async () => {
      // Another of the person's profiles, still a draft, held by A.
      const r = await db.execute<{ item_id: string }>(rawSql`
        INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, custodian_org_id, lifecycle_status, item_state)
        VALUES (${primary.network}, ${primary.domain}, ${primary.item_type}, 'http://x', 'http://x/schema', ${participant_user_id}, ${agg_a.org_id}, 'draft', ${JSON.stringify(generateMinimalItemState(primary.schema))}::jsonb)
        RETURNING item_id`);
      otherDraft = r.rows[0]?.item_id ?? '';
      extra_item_ids.push(otherDraft);
      const { moveCustodian } = await import('@/services/items/move_custodian');
      await moveCustodian({ ...key(), to_org_id: agg_b.org_id }, 'account:test');
    });

    afterAll(async () => {
      const { moveCustodian } = await import('@/services/items/move_custodian');
      await moveCustodian({ ...key(), to_org_id: agg_a.org_id }, 'account:test');
    });

    it('refuses age with 403, leaving the account and the other drafts unchanged', async () => {
      const before = (await store.findAccountById(participant_user_id))?.age ?? null;
      const res = await update(agg_b, { age: 41 });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('ACCOUNT_NOT_OWNED_BY_ORG');
      expect((await store.findAccountById(participant_user_id))?.age ?? null).toBe(before);
      expect(await statusOf(otherDraft)).toBe('draft');
    });

    it('refuses user-level consent with 403 and records nothing', async () => {
      const before = await consentCount();
      const res = await update(agg_b, {
        compliance: [
          { key: 'user_terms', value: true },
          { key: 'user_privacy', value: true },
        ],
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('ACCOUNT_NOT_OWNED_BY_ORG');
      expect(await consentCount()).toBe(before);
    });

    it('allows an item-only update of the held profile', async () => {
      const res = await update(agg_b, { source_id: `src-${ts}` });
      expect(res.statusCode).toBe(200);
    });
  });

  it('the onboarding org may still set age through an update of a profile it holds', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': agg_a.raw_key, 'x-acting-org-id': agg_a.org_id, 'content-type': 'application/json' },
      payload: {
        email: `participant-${ts}@a.test`,
        name: 'Velu Murugan',
        channel: 'bulk',
        network: primary.network,
        domain: primary.domain,
        item_type: primary.item_type,
        item_id,
        age: 33,
      },
    });
    expect(res.statusCode).toBe(200);
    expect((await store.findAccountById(participant_user_id))?.age).toBe(33);
  });
});

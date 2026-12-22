/**
 * A network_service caller listing and updating a participant's actions with `acting_as_user_id`.
 * Needs SERVED_DOMAINS=blue_dot/seeker,blue_dot/provider and NETWORK_CONFIG_LOCAL_FILE on the blue_dot network.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { and, eq, inArray } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const served = process.env.SERVED_DOMAINS ?? '';
const can_run = Boolean(pg_url) && served.includes('blue_dot/seeker') && served.includes('blue_dot/provider');
const describeIf = can_run ? describe : describe.skip;

const hash_key = (raw: string) => createHash('sha256').update(raw).digest('base64url');

const newOrg = (type: 'network_service' | 'aggregator', label: string) => ({
  type,
  org_id: `org_${randomUUID()}`,
  apikey_id: `key_${randomUUID()}`,
  member_id: `mem_${randomUUID()}`,
  raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
  slug: `${label}-${Date.now()}-${randomUUID().slice(0, 6)}`,
});

describeIf('service caller acting for a participant on /action/fetch and /action/update-status (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let auth: typeof import('../../../../../db/postgres/schema/auth.js');
  let items: typeof import('@dpg/database').items;
  let item_actions: typeof import('@dpg/database').item_actions;
  let consent_record: typeof import('@api/db/postgres/schema').consent_record;
  let store: typeof import('@/services/accounts/account_store');
  let instance_url: string;

  const ns = newOrg('network_service', 'ns-on-behalf');
  const agg = newOrg('aggregator', 'agg-on-behalf');
  const other_ns = newOrg('network_service', 'ns-not-member');
  const svc_user_id = randomUUID();

  const adult = { user_id: randomUUID(), item_id: randomUUID(), age: 30 };
  const minor = { user_id: randomUUID(), item_id: randomUUID(), age: 15 };
  const provider = { user_id: randomUUID(), item_id: randomUUID(), age: 40 };
  const no_age_seeker = { user_id: randomUUID(), item_id: randomUUID(), age: null };
  const no_age_provider = { user_id: randomUUID(), item_id: randomUUID(), age: null };
  const user_ids = [svc_user_id, adult.user_id, minor.user_id, provider.user_id, no_age_seeker.user_id, no_age_provider.user_id];
  const action_ids: string[] = [];

  const headers = (org: { raw_key: string; org_id: string } = ns) => ({
    'x-api-key': org.raw_key,
    'x-acting-org-id': org.org_id,
  });

  const seedAction = async (opts: {
    type: 'connect' | 'apply';
    from: { user_id: string; item_id: string; domain: 'seeker' | 'provider' };
    to: { user_id: string; item_id: string; domain: 'seeker' | 'provider' };
    status?: string;
    update_count?: number;
  }) => {
    const { ensureActionPartition } = await import('@dpg/database');
    await ensureActionPartition(db, 'blue_dot', opts.type);
    const action_id = randomUUID();
    await db.insert(item_actions).values({
      action_id,
      action_type: opts.type,
      partition_network: 'blue_dot',
      action_status: opts.status ?? 'created',
      update_count: opts.update_count ?? 0,
      source_item_network: 'blue_dot',
      source_item_domain: opts.from.domain,
      source_item_type: 'profile_1.0',
      source_item_id: opts.from.item_id,
      source_item_instance_url: instance_url,
      source_item_owner: opts.from.user_id,
      target_item_network: 'blue_dot',
      target_item_domain: opts.to.domain,
      target_item_type: 'profile_1.0',
      target_item_id: opts.to.item_id,
      target_item_instance_url: instance_url,
      target_item_owner: opts.to.user_id,
    });
    action_ids.push(action_id);
    return action_id;
  };

  type Participant = { user_id: string; item_id: string; age: number | null };
  const seekerOf = (p: Participant) => ({ ...p, domain: 'seeker' as const });
  const providerRef = { ...provider, domain: 'provider' as const };
  const notMemberHeaders = { 'x-api-key': ns.raw_key, 'x-acting-org-id': other_ns.org_id };

  beforeAll(async () => {
    db = (await import('@api/db/postgres/drizzle_config')).db;
    auth = await import('../../../../../db/postgres/schema/auth.js');
    const database = await import('@dpg/database');
    items = database.items;
    item_actions = database.item_actions;
    consent_record = (await import('@api/db/postgres/schema')).consent_record;
    store = await import('@/services/accounts/account_store');
    instance_url = (await import('@/config')).getCurrentApiBaseUrl();

    const action_routes = (await import('../action_routes.js')).default;
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    await app.register(action_routes, { prefix: '/api/v1/action' });
    await app.ready();

    const now = new Date();
    for (const seed of [
      { id: svc_user_id, accountType: 'service' as const, email: null },
      ...[adult, minor, provider, no_age_seeker, no_age_provider].map((p) => ({
        id: p.user_id, accountType: 'participant' as const, email: `${p.user_id}@a.test`, account: { age: p.age },
      })),
    ]) {
      const created = await store.createAccount({
        ...seed,
        subject: `on-behalf-${seed.id}`,
        name: 'participant',
        emailVerified: seed.email !== null,
        phone: null,
        phoneVerified: false,
        actor: 'service:integration-test',
      });
      if (!created.ok) throw new Error(`account seed failed: ${created.code}`);
    }
    await db.insert(auth.organization).values(
      [ns, agg, other_ns].map((o) => ({ id: o.org_id, slug: o.slug, name: o.slug, type: o.type, createdAt: now })),
    );
    await db.insert(auth.member).values(
      [ns, agg].map((o) => ({ id: o.member_id, organizationId: o.org_id, userId: svc_user_id, role: 'service', createdAt: now })),
    );
    await db.insert(auth.apikey).values(
      [ns, agg].map((o) => ({
        id: o.apikey_id,
        name: o.slug,
        key: hash_key(o.raw_key),
        userId: svc_user_id,
        referenceId: svc_user_id,
        configId: 'default',
        start: o.raw_key.slice(0, 6),
        prefix: 'sk_signals_',
        enabled: true,
        rateLimitEnabled: false,
        createdAt: now,
        updatedAt: now,
      })),
    );

    const { ensureItemPartition } = await import('@dpg/database');
    await ensureItemPartition(db, 'blue_dot', 'seeker');
    await ensureItemPartition(db, 'blue_dot', 'provider');
    await db.insert(items).values([
      ...[adult, minor, no_age_seeker].map((p) => ({ domain: 'seeker', p })),
      ...[provider, no_age_provider].map((p) => ({ domain: 'provider', p })),
    ].map(({ domain, p }) => ({
      item_network: 'blue_dot',
      item_domain: domain,
      item_type: 'profile_1.0',
      item_id: p.item_id,
      item_instance_url: instance_url,
      item_schema_url: `${instance_url}/schema`,
      item_state: {},
      item_locations: [],
      created_by: p.user_id,
      lifecycle_status: 'live',
    })));
  });

  afterAll(async () => {
    try {
      if (action_ids.length > 0) {
        await db.delete(consent_record).where(inArray(consent_record.actionId, action_ids));
        await db.delete(item_actions).where(inArray(item_actions.action_id, action_ids));
      }
      await db.delete(items).where(inArray(items.created_by, user_ids));
      await db.delete(auth.apikey).where(inArray(auth.apikey.id, [ns.apikey_id, agg.apikey_id]));
      await db.delete(auth.member).where(inArray(auth.member.id, [ns.member_id, agg.member_id]));
      for (const id of user_ids) await store.deleteAccount(id);
      await db.delete(auth.organization).where(inArray(auth.organization.id, [ns.org_id, agg.org_id, other_ns.org_id]));
    } catch (err) {
      console.error('integration test cleanup failed:', err);
    }
    if (app) await app.close();
  });

  describe('GET /action/fetch', () => {
    let received_id: string;
    let sent_id: string;

    beforeAll(async () => {
      received_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      sent_id = await seedAction({ type: 'apply', from: seekerOf(adult), to: providerRef });
    });

    const fetchAs = (query: string, h: Record<string, string> = headers()) =>
      app.inject({ method: 'GET', url: `/api/v1/action/fetch?${query}`, headers: h });

    it("without acting_as_user_id the bot key lists the service user's own actions, as today", async () => {
      const res = await fetchAs('ownership_role=all');
      expect(res.statusCode).toBe(200);
      expect(res.json().actions).toEqual([]);
    });

    it("lists the participant's sent and received actions", async () => {
      const res = await fetchAs(`ownership_role=all&acting_as_user_id=${adult.user_id}`);
      expect(res.statusCode).toBe(200);
      const byId = new Map(
        res.json().actions.map((a: { action_id: string; ownership_roles: string[] }) => [a.action_id, a.ownership_roles]),
      );
      expect(byId.get(received_id)).toEqual(['received']);
      expect(byId.get(sent_id)).toEqual(['initiated']);
    });

    it('keeps the existing filters', async () => {
      const res = await fetchAs(`ownership_role=received&acting_as_user_id=${adult.user_id}`);
      expect(res.statusCode).toBe(200);
      expect(res.json().actions.map((a: { action_id: string }) => a.action_id)).toEqual([received_id]);
    });

    it('400 CANNOT_OVERRIDE_SELF without x-acting-org-id', async () => {
      const res = await fetchAs(`acting_as_user_id=${adult.user_id}`, { 'x-api-key': ns.raw_key });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('CANNOT_OVERRIDE_SELF');
    });

    it('403 ACTING_ORG_TYPE_NOT_ALLOWED for an aggregator org', async () => {
      const res = await fetchAs(`acting_as_user_id=${adult.user_id}`, headers(agg));
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
    });

    it('404 USER_NOT_FOUND for an unknown participant', async () => {
      const res = await fetchAs(`acting_as_user_id=${randomUUID()}`);
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('USER_NOT_FOUND');
    });

    it('400 U18_NOT_ALLOWED for a minor', async () => {
      const res = await fetchAs(`acting_as_user_id=${minor.user_id}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('U18_NOT_ALLOWED');
    });

    it('403 ACTING_ORG_NOT_MEMBER when the caller is not a member of the named org', async () => {
      const res = await fetchAs(`acting_as_user_id=${adult.user_id}`, notMemberHeaders);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('ACTING_ORG_NOT_MEMBER');
    });

    it('400 U18_NOT_ALLOWED for a participant with a seeker profile and no age on file', async () => {
      const res = await fetchAs(`acting_as_user_id=${no_age_seeker.user_id}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('U18_NOT_ALLOWED');
    });

    it('lists the actions of a provider with no age on file, whose domain needs no guardian', async () => {
      const action_id = await seedAction({ type: 'apply', from: seekerOf(adult), to: { ...no_age_provider, domain: 'provider' } });
      const res = await fetchAs(`acting_as_user_id=${no_age_provider.user_id}`);
      expect(res.statusCode).toBe(200);
      expect(res.json().actions.map((a: { action_id: string }) => a.action_id)).toEqual([action_id]);
    });

    it("403 FORBIDDEN_ITEM for an item_id that is not the participant's", async () => {
      const res = await fetchAs(`acting_as_user_id=${adult.user_id}&item_id=${provider.item_id}`);
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('FORBIDDEN_ITEM');
    });
  });

  describe('POST /action/update-status', () => {
    const update = (rows: unknown[], h: Record<string, string> = headers()) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/action/update-status',
        headers: { ...h, 'content-type': 'application/json' },
        payload: rows,
      });

    const statusOf = async (action_id: string) => {
      const [row] = await db
        .select({ status: item_actions.action_status })
        .from(item_actions)
        .where(eq(item_actions.action_id, action_id));
      return row?.status;
    };

    it('accepts on behalf with consent, and records the consent as given through the service', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([
        { action_id, action_status: 'accepted', acting_as_user_id: adult.user_id, consent: { acknowledged: true, version: 1 } },
      ]);
      expect(res.statusCode).toBe(200);
      expect(res.json().results[0]).toMatchObject({ status: 'success', action_status: 'accepted' });
      expect(await statusOf(action_id)).toBe('accepted');

      const consent = await db
        .select({ userId: consent_record.userId, itemId: consent_record.itemId, metadata: consent_record.metadata })
        .from(consent_record)
        .where(and(eq(consent_record.actionId, action_id), eq(consent_record.actionStage, 'accept')));
      expect(consent).toEqual([
        {
          userId: adult.user_id,
          itemId: adult.item_id,
          metadata: { via: 'action_update_on_behalf', acting_org_id: ns.org_id },
        },
      ]);
    });

    it('CONSENT_REQUIRED for an accept without consent', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([{ action_id, action_status: 'accepted', acting_as_user_id: adult.user_id }]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('CONSENT_REQUIRED');
      expect(await statusOf(action_id)).toBe('created');
    });

    it('rejects on behalf', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: adult.user_id }]);
      expect(res.statusCode).toBe(200);
      expect(await statusOf(action_id)).toBe('rejected');
    });

    it("cancels the participant's own request on behalf", async () => {
      const action_id = await seedAction({ type: 'apply', from: seekerOf(adult), to: providerRef });
      const res = await update([{ action_id, action_status: 'cancelled', acting_as_user_id: adult.user_id }]);
      expect(res.statusCode).toBe(200);
      expect(await statusOf(action_id)).toBe('cancelled');
    });

    it('RECEIVER_ALREADY_ACTED for a cancel after the receiver answered', async () => {
      const action_id = await seedAction({
        type: 'apply', from: seekerOf(adult), to: providerRef, status: 'accepted', update_count: 1,
      });
      const res = await update([{ action_id, action_status: 'cancelled', acting_as_user_id: adult.user_id }]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('RECEIVER_ALREADY_ACTED');
    });

    it('NOT_TARGET_ITEM_OWNER when the participant is not the receiver', async () => {
      const action_id = await seedAction({ type: 'apply', from: seekerOf(adult), to: providerRef });
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: adult.user_id }]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('NOT_TARGET_ITEM_OWNER');
    });

    it.each(['rejected', 'accepted'])('MINOR_ACTION_CHANNEL_BLOCKED for a minor (%s)', async (status) => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(minor) });
      const res = await update([
        { action_id, action_status: status, acting_as_user_id: minor.user_id, consent: { acknowledged: true, version: 1 } },
      ]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('MINOR_ACTION_CHANNEL_BLOCKED');
      expect(await statusOf(action_id)).toBe('created');
    });

    it('repeating an accept changes nothing and records no second consent', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const row = { action_id, action_status: 'accepted', acting_as_user_id: adult.user_id, consent: { acknowledged: true, version: 1 } };
      expect((await update([row])).statusCode).toBe(200);

      const retry = await update([row]);
      expect(retry.statusCode).toBe(200);
      expect(retry.json().results[0]).toMatchObject({ status: 'success', action_status: 'accepted', update_count: 1 });
      const consent = await db
        .select({ id: consent_record.id })
        .from(consent_record)
        .where(and(eq(consent_record.actionId, action_id), eq(consent_record.actionStage, 'accept')));
      expect(consent).toHaveLength(1);
    });

    it('repeating a cancel changes nothing', async () => {
      const action_id = await seedAction({ type: 'apply', from: seekerOf(adult), to: providerRef });
      const row = { action_id, action_status: 'cancelled', acting_as_user_id: adult.user_id };
      expect((await update([row])).statusCode).toBe(200);
      const retry = await update([row]);
      expect(retry.statusCode).toBe(200);
      expect(retry.json().results[0]).toMatchObject({ status: 'success', action_status: 'cancelled' });
    });

    it('MINOR_ACTION_CHANNEL_BLOCKED for a seeker with no age on file', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(no_age_seeker) });
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: no_age_seeker.user_id }]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('MINOR_ACTION_CHANNEL_BLOCKED');
      expect(await statusOf(action_id)).toBe('created');
    });

    it('rejects for a provider with no age on file, whose domain needs no guardian', async () => {
      const action_id = await seedAction({ type: 'apply', from: seekerOf(adult), to: { ...no_age_provider, domain: 'provider' } });
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: no_age_provider.user_id }]);
      expect(res.statusCode).toBe(200);
      expect(await statusOf(action_id)).toBe('rejected');
    });

    it('ACTING_ORG_NOT_MEMBER when the caller is not a member of the named org', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: adult.user_id }], notMemberHeaders);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('ACTING_ORG_NOT_MEMBER');
      expect(await statusOf(action_id)).toBe('created');
    });

    it('ACTING_ORG_TYPE_NOT_ALLOWED for an aggregator org', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: adult.user_id }], headers(agg));
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
    });

    it('CANNOT_OVERRIDE_SELF without x-acting-org-id', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update(
        [{ action_id, action_status: 'rejected', acting_as_user_id: adult.user_id }],
        { 'x-api-key': ns.raw_key },
      );
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('CANNOT_OVERRIDE_SELF');
    });

    it('USER_NOT_FOUND for an unknown participant', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: randomUUID() }]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('USER_NOT_FOUND');
    });

    it('returns per-row results for a batch with a good and a refused row', async () => {
      const good = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const refused = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(minor) });
      const res = await update([
        { action_id: good, action_status: 'rejected', acting_as_user_id: adult.user_id },
        { action_id: refused, action_status: 'rejected', acting_as_user_id: minor.user_id },
      ]);
      expect(res.statusCode).toBe(207);
      expect(res.json().results.map((r: { status: string }) => r.status)).toEqual(['success', 'error']);
      expect(await statusOf(good)).toBe('rejected');
      expect(await statusOf(refused)).toBe('created');
    });

    it('without acting_as_user_id the bot key is still refused as not the owner, as today', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([{ action_id, action_status: 'rejected' }]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0].error).toBe('NOT_TARGET_ITEM_OWNER');
    });
  });
});

/**
 * A network_service caller answering a participant's requests with `acting_as_user_id`
 * (#1266), through the real route, service and database. Reading them is covered by
 * actions_read.integration.test.ts.
 * Needs SERVED_DOMAINS=blue_dot/seeker,blue_dot/provider and NETWORK_CONFIG_LOCAL_FILE on the blue_dot network.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { and, eq, inArray } from 'drizzle-orm';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { deleteAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { recordConsent } from '@/services/consent/ledger';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

vi.mock('@/notifications/notify_actions', () => ({ dispatchActionNotifications: async () => {} }));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const served = process.env.SERVED_DOMAINS ?? '';
const can_run = Boolean(pg_url) && served.includes('blue_dot/seeker') && served.includes('blue_dot/provider');
const describeIf = can_run ? describe : describe.skip;

const hash_key = (raw: string) => createHash('sha256').update(raw).digest('base64url');

const newOrg = (label: string) => ({
  type: 'network_service',
  org_id: `org_${randomUUID()}`,
  apikey_id: `key_${randomUUID()}`,
  member_id: `mem_${randomUUID()}`,
  raw_key: `sk_signals_${randomBytes(24).toString('hex')}`,
  slug: `${label}-${Date.now()}-${randomUUID().slice(0, 6)}`,
});

describeIf('service caller acting for a participant on /action/update-status (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let auth: typeof import('../../../../../db/postgres/schema/auth.js');
  let items: typeof import('@dpg/database').items;
  let item_actions: typeof import('@dpg/database').item_actions;
  let action_events: typeof import('@dpg/database').action_events;
  let consent_record: typeof import('@api/db/postgres/schema').consent_record;
  let instance_url: string;

  const ns = newOrg('ns-on-behalf');
  const other_ns = newOrg('ns-not-member');
  const svc_user_id = randomUUID();

  const adult = { user_id: randomUUID(), item_id: randomUUID(), age: 30 };
  const minor = { user_id: randomUUID(), item_id: randomUUID(), age: 15 };
  const provider = { user_id: randomUUID(), item_id: randomUUID(), age: 40 };
  const no_age_seeker = { user_id: randomUUID(), item_id: randomUUID(), age: null };
  const no_age_provider = { user_id: randomUUID(), item_id: randomUUID(), age: null };
  /** An adult guardian: their own profile, and one they hold for a child in each domain. */
  const guardian = { user_id: randomUUID(), item_id: randomUUID(), age: 40 };
  const childs_seeker = { ...guardian, item_id: randomUUID() };
  const childs_provider = { ...guardian, item_id: randomUUID() };
  const people = [adult, minor, provider, no_age_seeker, no_age_provider, guardian];
  const user_ids = [svc_user_id, ...people.map((p) => p.user_id)];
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
    action_events = database.action_events;
    consent_record = (await import('@api/db/postgres/schema')).consent_record;
    instance_url = (await import('@/config')).getCurrentApiBaseUrl();

    const action_routes = (await import('../action_routes.js')).default;
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    await app.register(action_routes, { prefix: '/api/v1/action' });
    await app.ready();

    const now = new Date();
    await seedAccount(svc_user_id);
    for (const p of people) await seedAccount(p.user_id, { accountType: 'participant', account: { age: p.age } });
    await db.insert(auth.organization).values(
      [ns, other_ns].map((o) => ({ id: o.org_id, slug: o.slug, name: o.slug, type: o.type, createdAt: now })),
    );
    await db.insert(auth.member).values(
      [ns].map((o) => ({ id: o.member_id, organizationId: o.org_id, userId: svc_user_id, role: 'service', createdAt: now })),
    );
    await db.insert(auth.apikey).values(
      [ns].map((o) => ({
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
      ...[adult, minor, no_age_seeker, guardian, childs_seeker].map((p) => ({ domain: 'seeker', p })),
      ...[provider, no_age_provider, childs_provider].map((p) => ({ domain: 'provider', p })),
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
      subject_birth_year: p === childs_seeker || p === childs_provider ? new Date().getUTCFullYear() - 12 : null,
      lifecycle_status: 'live',
    })));
  });

  afterAll(async () => {
    try {
      if (action_ids.length > 0) {
        await deleteConsentRecords(inArray(consent_record.actionId, action_ids));
        await db.delete(action_events).where(inArray(action_events.action_id, action_ids));
        await db.delete(item_actions).where(inArray(item_actions.action_id, action_ids));
      }
      await db.delete(items).where(inArray(items.created_by, user_ids));
      await db.delete(auth.apikey).where(inArray(auth.apikey.id, [ns.apikey_id]));
      await db.delete(auth.member).where(inArray(auth.member.id, [ns.member_id]));
      await Promise.all(user_ids.map((id) => deleteAccount(id)));
      await db.delete(auth.organization).where(inArray(auth.organization.id, [ns.org_id, other_ns.org_id]));
    } catch (err) {
      console.error('integration test cleanup failed:', err);
    }
    if (app) await app.close();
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
        .select({
          userId: consent_record.userId,
          itemId: consent_record.itemId,
          onBehalfOrgId: consent_record.onBehalfOrgId,
          givenBy: consent_record.givenBy,
          recordedBy: consent_record.actorAccountId,
        })
        .from(consent_record)
        .where(and(eq(consent_record.actionId, action_id), eq(consent_record.actionStage, 'accept')));
      expect(consent).toEqual([
        {
          userId: adult.user_id,
          itemId: adult.item_id,
          onBehalfOrgId: ns.org_id,
          givenBy: 'self',
          recordedBy: svc_user_id,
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

    it.each([
      { from: 'created', to: 'banana', error: 'ACTION_STATUS_UNKNOWN' },
      { from: 'accepted', to: 'created', error: 'INVALID_STATUS_TRANSITION' },
      { from: 'rejected', to: 'accepted', error: 'INVALID_STATUS_TRANSITION' },
    ])('$error for $from to $to (#1304)', async ({ from, to, error }) => {
      const action_id = await seedAction({
        type: 'connect', from: providerRef, to: seekerOf(adult), status: from, update_count: from === 'created' ? 0 : 1,
      });
      const res = await update([
        { action_id, action_status: to, acting_as_user_id: adult.user_id, consent: { acknowledged: true, version: 1 } },
      ]);
      expect(res.statusCode).toBe(422);
      expect(res.json().results[0]).toMatchObject({ error });
      expect(await statusOf(action_id)).toBe(from);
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

    it('identical accepts sent at the same moment change the request once', async () => {
      const action_id = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const row = { action_id, action_status: 'accepted', acting_as_user_id: adult.user_id, consent: { acknowledged: true, version: 1 } };
      const answers = await Promise.all(Array.from({ length: 6 }, () => update([row])));

      const results = answers.map((res) => res.json().results[0]);
      expect(results.filter((r) => r.status === 'success').length).toBeGreaterThanOrEqual(1);
      for (const result of results) {
        expect(result).toMatchObject(
          result.status === 'success' ? { action_status: 'accepted', update_count: 1 } : { error: 'ACTION_CONFLICT' },
        );
      }
      expect(await statusOf(action_id)).toBe('accepted');
      const events = await db
        .select({ status: action_events.action_status })
        .from(action_events)
        .where(eq(action_events.action_id, action_id));
      expect(events).toEqual([{ status: 'accepted' }]);
      const consent = await db
        .select({ id: consent_record.id })
        .from(consent_record)
        .where(eq(consent_record.actionId, action_id));
      expect(consent).toHaveLength(1);
    });

    it('repeating a cancel changes nothing', async () => {
      const action_id = await seedAction({ type: 'apply', from: seekerOf(adult), to: providerRef });
      const row = { action_id, action_status: 'cancelled', acting_as_user_id: adult.user_id };
      const first = await update([row]);
      expect(first.statusCode).toBe(200);
      const retry = await update([row]);
      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toEqual(first.json());
      // The whole answer: no version, nothing of the other side, no coordinator.
      expect(retry.json().results).toEqual([
        { index: 0, status: 'success', action_id, action_type: 'apply', action_status: 'cancelled', update_count: 1 },
      ]);
      const events = await db
        .select({ status: action_events.action_status })
        .from(action_events)
        .where(eq(action_events.action_id, action_id));
      expect(events).toEqual([{ status: 'cancelled' }]);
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
      const res = await update([{ action_id, action_status: 'rejected', acting_as_user_id: adult.user_id }], {
        ...headers(),
        'x-acting-org-id': randomUUID(),
        'x-acting-coordinator-id': randomUUID(),
      });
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

    it('ACTING_AS_REQUIRED for the entry that names no person; the others go through', async () => {
      const unnamed = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const named = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const res = await update([
        { action_id: unnamed, action_status: 'rejected' },
        { action_id: named, action_status: 'rejected', acting_as_user_id: adult.user_id },
      ]);
      expect(res.statusCode).toBe(207);
      expect(res.json().results).toMatchObject([{ error: 'ACTING_AS_REQUIRED' }, { status: 'success' }]);
      expect(await statusOf(unnamed)).toBe('created');
      expect(await statusOf(named)).toBe('rejected');
    });

    it('checks each entry of a list as its own person', async () => {
      const adults = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(adult) });
      const guardians = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(guardian) });
      const swapped = await update([
        { action_id: guardians, action_status: 'rejected', acting_as_user_id: adult.user_id },
        { action_id: adults, action_status: 'rejected', acting_as_user_id: guardian.user_id },
      ]);
      expect(swapped.statusCode).toBe(422);
      expect(swapped.json().results).toMatchObject([{ error: 'NOT_TARGET_ITEM_OWNER' }, { error: 'NOT_TARGET_ITEM_OWNER' }]);
      expect([await statusOf(adults), await statusOf(guardians)]).toEqual(['created', 'created']);

      const own = await update([
        { action_id: adults, action_status: 'rejected', acting_as_user_id: adult.user_id },
        { action_id: guardians, action_status: 'rejected', acting_as_user_id: guardian.user_id },
      ]);
      expect(own.statusCode, own.body).toBe(200);
      expect([await statusOf(adults), await statusOf(guardians)]).toEqual(['rejected', 'rejected']);
    });

    it("cannot withdraw another person's request, sent or already withdrawn", async () => {
      const action_id = await seedAction({ type: 'apply', from: seekerOf(guardian), to: providerRef });
      const res = await update([{ action_id, action_status: 'cancelled', acting_as_user_id: adult.user_id }]);
      expect(res.json().results[0].error).toBe('NOT_SOURCE_ITEM_OWNER');
      expect(await statusOf(action_id)).toBe('created');

      const withdrawn = await seedAction({ type: 'apply', from: seekerOf(guardian), to: providerRef, status: 'cancelled', update_count: 1 });
      const repeat = await update([{ action_id: withdrawn, action_status: 'cancelled', acting_as_user_id: adult.user_id }]);
      expect(repeat.statusCode).toBe(422);
      expect(repeat.json().results[0].error).toBe('ACTION_CANCELLED');
    });

    it.each(['seeker', 'provider'] as const)("does not act on a child's %s profile held by an adult guardian", async (domain) => {
      const child = domain === 'seeker' ? childs_seeker : childs_provider;
      const from = domain === 'seeker' ? providerRef : seekerOf(adult);
      const received = await seedAction({ type: domain === 'seeker' ? 'connect' : 'apply', from, to: { ...child, domain } });
      const sent = await seedAction({
        type: domain === 'seeker' ? 'apply' : 'connect', from: { ...child, domain }, to: from,
      });
      const res = await update([
        { action_id: received, action_status: 'rejected', acting_as_user_id: guardian.user_id },
        { action_id: sent, action_status: 'cancelled', acting_as_user_id: guardian.user_id },
      ]);
      expect(res.statusCode, res.body).toBe(422);
      expect(res.json().results.map((r: { error: string }) => r.error)).toEqual([
        'MINOR_ACTION_CHANNEL_BLOCKED',
        'MINOR_ACTION_CHANNEL_BLOCKED',
      ]);
      expect([await statusOf(received), await statusOf(sent)]).toEqual(['created', 'created']);
    });

    it('CONSENT_REQUIRED once the person withdrew the platform terms; withdrawing a request still works', async () => {
      const received = await seedAction({ type: 'connect', from: providerRef, to: seekerOf(guardian) });
      const sent = await seedAction({ type: 'apply', from: seekerOf(guardian), to: providerRef });
      await recordConsent(db, [
        {
          level: 'user',
          consentCategory: 'terms',
          userId: guardian.user_id,
          network: 'blue_dot',
          documentVersion: 1,
          source: 'self',
          acceptedAt: new Date(),
          decision: 'withdrawn',
        },
      ]);
      try {
        const res = await update([
          { action_id: received, action_status: 'rejected', acting_as_user_id: guardian.user_id },
          { action_id: sent, action_status: 'cancelled', acting_as_user_id: guardian.user_id },
        ]);
        expect(res.json().results).toMatchObject([{ error: 'CONSENT_REQUIRED' }, { status: 'success' }]);
        expect(await statusOf(received)).toBe('created');
      } finally {
        await deleteConsentRecords(eq(consent_record.userId, guardian.user_id));
      }
    });
  });
});

/**
 * U18 Phase 5b Task 3 — integration test for the guardian action gate wired
 * into POST /api/v1/actions/{action_id}/status (the accept hot path).
 *
 * Network: blue_dot   Action: apply   Interaction: seeker -> provider
 *   - blue_dot's `seeker` and `provider` domains are both
 *     `guardian_consent_required` (examples/schemas/blue_dot/network.json).
 *   - `apply`'s seeker->provider interaction has an empty requirement_schema
 *     and reveals_pii_on_status: ["accepted"] — the adult receiver-consent
 *     gate (unrelated to the guardian gate) still requires
 *     `consent: { acknowledged: true, version: 1 }` on every
 *     status change that transitions to "accepted", so every
 *     accept payload below includes it (mirrors consent_flow.integration.test.ts).
 *
 * The party who must clear the guardian gate at accept is the ACCEPTING
 * party (the target-item owner — the provider here), per the handler
 * comment in services/actions/change_action_status.ts. So this suite seeds a MINOR provider
 * (the ward accepting an application) and an ADULT provider, each accepting
 * a distinct `apply` action from the same adult seeker.
 *
 * Flow under test:
 *   1. Seed an adult seeker + a minor's provider profile owned by an adult
 *      guardian (`items.subject_birth_year`, #1095) + an ADULT provider.
 *   2. Create two `apply` actions (seeker -> minor provider, seeker -> adult
 *      provider) via the real /action/perform endpoint (status: created).
 *   3. Minor provider calls /action/update-status to "accepted" with NO
 *      guardian_otp -> per-item GUARDIAN_OTP_REQUIRED in the bulk envelope
 *      (422, since this is a single-item batch that fails), and a 6-digit
 *      OTP nonce exists in Redis at the action scope. This is a per-item
 *      BulkItemFailure (mirrors perform_action.ts, commit bc87fd0), NOT an
 *      HTTP 428 — runBulk is sequential best-effort, so a real HTTP status
 *      here would apply to the whole batch while trailing items kept
 *      running underneath it (see the mixed-batch test below).
 *   4. Read that OTP from Redis, re-call with `guardian_otp` -> 200, status
 *      advances to "accepted", and a guardian-source `action` consent_record
 *      row exists (accept stage).
 *   5. Adult provider accepts the identical way (no guardian_otp) -> 200
 *      directly, no challenge — proves the gate is a no-op for adults (no
 *      regression on today's adult accept path).
 *   6. A mixed batch [minor-accept-no-otp, adult-accept] in a single call ->
 *      both items are reported per-item in the same envelope (207): the
 *      minor item is GUARDIAN_OTP_REQUIRED and does NOT commit, the adult
 *      item commits normally — proving a blocked guardian item can no
 *      longer hide a trailing item's PII-revealing commit behind a
 *      whole-batch HTTP status.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/routes/v1/action/__tests__/u18_update_action_status.integration.test.ts
 *
 * Skip condition: if POSTGRES_URL/POSTGRES_USER is unset the suite is
 * describe.skip'd so CI without a live DB stays green.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { and, eq, inArray } from 'drizzle-orm';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

// Guardian OTP send -> recorded, no real notifier. Only the code's hash is in
// Redis, so the test reads the code from the recorded send. Mocked before app import.
const { sentOtps } = vi.hoisted(() => ({ sentOtps: [] as string[] }));
vi.mock('@/utils/notificationClient', () => ({
  getNotificationClient: () => ({
    send: async (event: { variables?: { message?: string } }) => {
      if (event.variables?.message) sentOtps.push(event.variables.message);
      return { ok: true, status: 202, body: { notification_event_id: 'ne', correlation_id: 'c' } };
    },
  }),
}));

// A header names a signed-in owner for the /actions routes (no Keycloak);
// without it the real middleware runs, so the api-key seeding still works.
vi.mock('@api/plugins/auth/auth_middleware', async (importOriginal) => {
  const real = await importOriginal<typeof import('@api/plugins/auth/auth_middleware')>();
  const withTestUser =
    (next: typeof real.auth_middleware) => async (request: FastifyRequest, reply: FastifyReply) => {
      const id = request.headers['x-test-user'];
      if (typeof id !== 'string') return next(request, reply);
      Object.assign(request, { user: { id, email: `${id}@example.test`, name: 'T', role: 'user' } });
    };
  return {
    ...real,
    auth_middleware: withTestUser(real.auth_middleware),
    auth_middleware_if_enabled: withTestUser(real.auth_middleware_if_enabled),
  };
});

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const can_run = Boolean(pg_url);
const skip_reason = !pg_url
  ? 'POSTGRES_URL / POSTGRES_USER not set — skipping integration suite'
  : '';

const describeIf = can_run ? describe : describe.skip;

const NETWORK = 'blue_dot';
const SEEKER_DOMAIN = 'seeker';
const SEEKER_ITEM_TYPE = 'profile_1.0';
const PROVIDER_DOMAIN = 'provider';
const PROVIDER_ITEM_TYPE = 'job_posting_1.0';
const ACTION_TYPE = 'apply';
const CONSENT_VERSION = 1; // apply.initiate/accept.current_version in blue_dot consent.json

describeIf(`U18 guardian action gate — POST /actions/{id}/status (${NETWORK}/${ACTION_TYPE})${
  can_run ? '' : ` — ${skip_reason}`
}`, () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let authSchema: typeof import('../../../../../db/postgres/schema/auth.js');
  let itemsTable: typeof import('@dpg/database').items;
  let itemActionsTable: typeof import('@dpg/database').item_actions;
  let consentRecordTable: typeof import('@api/db/postgres/schema').consent_record;
  let redis: typeof import('@api/db/secondary/redis').redis;
  let setAccountAge: typeof import('@/services/account_age').setAccountAge;

  const listen_port = Number(process.env.API_PORT ?? 2742);
  const base_url = `http://localhost:${listen_port}`;

  // Adult seeker — initiates both applications.
  const seeker_user_id = randomUUID();
  const seeker_apikey_id = `key_${randomUUID()}`;
  const seeker_raw_key = `sk_signals_${randomBytes(24).toString('hex')}`;
  const seeker_email = `u18-accept-seeker-${Date.now()}@signals.local`;
  const seeker_item_id = randomUUID();

  // Guardian (adult) owning the minor's provider profile — the accepting party.
  const minor_provider_user_id = randomUUID();
  const minor_provider_apikey_id = `key_${randomUUID()}`;
  const minor_provider_raw_key = `sk_signals_${randomBytes(24).toString('hex')}`;
  const minor_provider_email = `u18-accept-minor-${Date.now()}@signals.local`;
  const minor_provider_item_id = randomUUID();

  // Provider (adult) on their own profile.
  const adult_provider_user_id = randomUUID();
  const adult_provider_apikey_id = `key_${randomUUID()}`;
  const adult_provider_raw_key = `sk_signals_${randomBytes(24).toString('hex')}`;
  const adult_provider_email = `u18-accept-adult-${Date.now()}@signals.local`;
  const adult_provider_item_id = randomUUID();

  const seeded_user_ids = [seeker_user_id, minor_provider_user_id, adult_provider_user_id];

  let minor_action_id: string;
  let adult_action_id: string;

  const guardianScope = (ownerUserId: string, sourceItemId: string, targetItemId: string) =>
    `guardian_action:${ownerUserId}:${ACTION_TYPE}:${sourceItemId}:${targetItemId}`;

  const performApply = async (apikey: string, sourceItemId: string, targetItemId: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/action/perform',
      headers: { 'x-api-key': apikey, 'content-type': 'application/json' },
      payload: {
        action_type: ACTION_TYPE,
        source_item: {
          item_network: NETWORK,
          item_domain: SEEKER_DOMAIN,
          item_type: SEEKER_ITEM_TYPE,
          item_id: sourceItemId,
        },
        target_item: {
          item_network: NETWORK,
          item_domain: PROVIDER_DOMAIN,
          item_type: PROVIDER_ITEM_TYPE,
          item_id: targetItemId,
          item_instance_url: base_url,
        },
        requirements_snapshot: {},
        consent: { acknowledged: true, version: CONSENT_VERSION },
      },
    });
    if (res.statusCode !== 201) {
      throw new Error(`seed perform failed: ${res.statusCode} ${res.body}`);
    }
    return res.json().results[0].action_id as string;
  };

  const acceptPayload = (guardian_otp?: string) => ({
    action_status: 'accepted',
    consent: { acknowledged: true, version: CONSENT_VERSION },
    ...(guardian_otp ? { guardian_otp } : {}),
  });
  const ownerHeaders = (userId: string) => ({ 'x-test-user': userId, 'content-type': 'application/json' });

  // The accept-side gate needs the accepting (provider) domain to be
  // guardian-gated; blue_dot's example network gates only `seeker`.
  let providerGated = false;

  beforeAll(async () => {
    const { getNetworkConfigById } = await import('@/network_configs');
    const { guardianConsentRequired } = await import('@/services/minor');
    providerGated = guardianConsentRequired(await getNetworkConfigById(NETWORK), PROVIDER_DOMAIN);
    const drizzle_mod = await import('@api/db/postgres/drizzle_config');
    const auth_mod = await import('../../../../../db/postgres/schema/auth.js');
    const database_pkg = await import('@dpg/database');
    const api_schema_mod = await import('@api/db/postgres/schema');
    const redis_mod = await import('@api/db/secondary/redis');
    const account_age_mod = await import('@/services/account_age');

    db = drizzle_mod.db;
    authSchema = auth_mod;
    itemsTable = database_pkg.items;
    itemActionsTable = database_pkg.item_actions;
    consentRecordTable = api_schema_mod.consent_record;
    redis = redis_mod.redis;
    setAccountAge = account_age_mod.setAccountAge;

    const action_routes_mod = await import('../action_routes.js');
    const actions_routes_mod = await import('../actions_routes.js');
    const network_routes_mod = await import('../../network/network_routes.js');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(action_routes_mod.default, { prefix: '/api/v1/action' });
    await app.register(actions_routes_mod.default, { prefix: '/api/v1/actions' });
    await app.register(network_routes_mod.default, { prefix: '/api/v1/network' });
    try {
      await app.listen({ port: listen_port, host: '127.0.0.1' });
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e?.code === 'EADDRINUSE') {
        throw new Error(
          `u18_update_action_status integration test requires port ${listen_port} to be free ` +
            `(set API_PORT). Is the dev server already running?`,
        );
      }
      throw err;
    }

    const { apikey } = authSchema;
    const { createAccount } = await import('@/services/accounts/account_store');
    const now = new Date();

    const seedUser = async (userId: string, email: string, apikeyId: string, rawKey: string) => {
      const seeded = await createAccount({
        id: userId,
        accountType: 'participant',
        subject: `sub-${userId}`,
        name: email,
        email,
        emailVerified: true,
        phone: null,
        phoneVerified: false,
        actor: 'service:integration-test',
      });
      if (!seeded.ok) throw new Error(`account seed failed: ${seeded.code}`);
      const hashed = createHash('sha256').update(rawKey).digest('base64url');
      await db.insert(apikey).values({
        id: apikeyId,
        name: apikeyId,
        key: hashed,
        userId,
        referenceId: userId,
        configId: 'default',
        start: rawKey.slice(0, 6),
        prefix: 'sk_signals_',
        enabled: true,
        rateLimitEnabled: false,
        createdAt: now,
        updatedAt: now,
      });
    };

    await seedUser(seeker_user_id, seeker_email, seeker_apikey_id, seeker_raw_key);
    await seedUser(
      minor_provider_user_id,
      minor_provider_email,
      minor_provider_apikey_id,
      minor_provider_raw_key,
    );
    await seedUser(
      adult_provider_user_id,
      adult_provider_email,
      adult_provider_apikey_id,
      adult_provider_raw_key,
    );

    await database_pkg.ensureItemPartition(db, NETWORK, SEEKER_DOMAIN);
    await database_pkg.ensureItemPartition(db, NETWORK, PROVIDER_DOMAIN);
    await database_pkg.ensureActionPartition(db, NETWORK, ACTION_TYPE);
    await database_pkg.ensureActionEventPartition(db, NETWORK, ACTION_TYPE);

    const insertLiveItem = async (
      itemId: string,
      domain: string,
      itemType: string,
      createdBy: string,
      subjectBirthYear: number | null = null,
    ) => {
      await db.insert(itemsTable).values({
        subject_birth_year: subjectBirthYear,
        item_network: NETWORK,
        item_domain: domain,
        item_type: itemType,
        item_id: itemId,
        item_instance_url: base_url,
        item_schema_url: `${base_url}/api/v1/network/schema/${NETWORK}/${domain}/${itemType}`,
        item_state: {},
        item_locations: [],
        created_by: createdBy,
        lifecycle_status: 'live',
      });
    };

    await insertLiveItem(seeker_item_id, SEEKER_DOMAIN, SEEKER_ITEM_TYPE, seeker_user_id);
    await insertLiveItem(
      minor_provider_item_id,
      PROVIDER_DOMAIN,
      PROVIDER_ITEM_TYPE,
      minor_provider_user_id,
      new Date().getUTCFullYear() - 11,
    );
    await insertLiveItem(
      adult_provider_item_id,
      PROVIDER_DOMAIN,
      PROVIDER_ITEM_TYPE,
      adult_provider_user_id,
    );

    // The guardian is an adult; the OTP goes to their own verified email.
    await setAccountAge(minor_provider_user_id, 40);

    // Seed one `apply` action per provider (seeker -> provider), status "created".
    minor_action_id = await performApply(seeker_raw_key, seeker_item_id, minor_provider_item_id);
    adult_action_id = await performApply(seeker_raw_key, seeker_item_id, adult_provider_item_id);
  });

  afterAll(async () => {
    const { apikey } = authSchema;
    const { deleteAccount } = await import('@/services/accounts/account_store');
    try {
      await db
        .delete(itemActionsTable)
        .where(
          inArray(itemActionsTable.target_item_owner, [
            minor_provider_user_id,
            adult_provider_user_id,
          ]),
        );
      await deleteConsentRecords(inArray(consentRecordTable.userId, seeded_user_ids));
      await db
        .delete(itemsTable)
        .where(
          and(
            eq(itemsTable.item_network, NETWORK),
            inArray(itemsTable.item_id, [
              seeker_item_id,
              minor_provider_item_id,
              adult_provider_item_id,
            ]),
          ),
        );
      await db
        .delete(apikey)
        .where(
          inArray(apikey.id, [
            seeker_apikey_id,
            minor_provider_apikey_id,
            adult_provider_apikey_id,
          ]),
        );
      for (const id of seeded_user_ids) await deleteAccount(id);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('u18_update_action_status integration test cleanup failed:', err);
    }

    const minorScope = guardianScope(
      minor_provider_user_id,
      minor_provider_item_id,
      seeker_item_id,
    );
    await redis.del(`guardian_otp:code:${minorScope}`);
    await redis.del(`guardian_otp:rl:${minorScope}`);
    await redis.del(`guardian_otp:vrl:${minorScope}`);

    if (app) await app.close();
  });

  it('minor provider accepting without guardian_otp -> 422 guardian_otp_required, OTP nonce present in Redis', async () => {
    if (!providerGated) {
      // eslint-disable-next-line no-console
      console.warn(`u18_update_action_status: ${NETWORK}/${PROVIDER_DOMAIN} is not guardian-gated; skipped.`);
      return;
    }
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/actions/${minor_action_id}/status`,
      headers: ownerHeaders(minor_provider_user_id),
      payload: acceptPayload(),
    });

    expect(res.statusCode, res.body).toBe(422);
    expect(res.json()).toMatchObject({ code: 'guardian_otp_required' });

    const scope = guardianScope(minor_provider_user_id, minor_provider_item_id, seeker_item_id);
    expect(await redis.get(`guardian_otp:code:${scope}`)).not.toBeNull();
    expect(sentOtps.at(-1)).toMatch(/^\d{6}$/);

    // The action must not have advanced.
    const [row] = await db
      .select({ action_status: itemActionsTable.action_status, update_count: itemActionsTable.update_count })
      .from(itemActionsTable)
      .where(eq(itemActionsTable.action_id, minor_action_id))
      .limit(1);
    expect(row).toMatchObject({ action_status: 'created', update_count: 0 });
  });

  it('minor provider re-calling with the issued guardian_otp -> 200, guardian accept consent row written, status advanced', async () => {
    if (!providerGated) {
      // eslint-disable-next-line no-console
      console.warn(`u18_update_action_status: ${NETWORK}/${PROVIDER_DOMAIN} is not guardian-gated; skipped.`);
      return;
    }
    const scope = guardianScope(minor_provider_user_id, minor_provider_item_id, seeker_item_id);
    const otp = sentOtps.at(-1);
    expect(otp).toMatch(/^\d{6}$/);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/actions/${minor_action_id}/status`,
      headers: ownerHeaders(minor_provider_user_id),
      payload: acceptPayload(otp!),
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ action_id: minor_action_id, action_status: 'accepted' });

    const rows = await db
      .select()
      .from(consentRecordTable)
      .where(
        and(
          eq(consentRecordTable.userId, minor_provider_user_id),
          eq(consentRecordTable.itemId, minor_provider_item_id),
          eq(consentRecordTable.level, 'item'),
          eq(consentRecordTable.consentCategory, 'action'),
          eq(consentRecordTable.source, 'guardian'),
        ),
      );

    expect(rows).toHaveLength(1);
    expect(rows[0].actionType).toBe(ACTION_TYPE);
    expect(rows[0].actionStage).toBe('accept');
    expect(rows[0].actionId).toBe(minor_action_id);
    expect(rows[0].documentVersion).toBe(CONSENT_VERSION);
    expect(rows[0].metadata).toEqual({ variant: 'u18' });

    // The adult receiver-consent row (source: 'action') is written alongside it.
    const adultRows = await db
      .select()
      .from(consentRecordTable)
      .where(
        and(
          eq(consentRecordTable.actionId, minor_action_id),
          eq(consentRecordTable.source, 'action'),
          eq(consentRecordTable.actionStage, 'accept'),
        ),
      );
    expect(adultRows).toHaveLength(1);

    // The nonce is single-use — consumed by verifyGuardianOtp on success.
    const remaining = await redis.get(`guardian_otp:code:${scope}`);
    expect(remaining).toBeNull();
  });

  it('adult provider on their own profile accepting -> 200 directly, no guardian challenge (no adult regression)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/actions/${adult_action_id}/status`,
      headers: ownerHeaders(adult_provider_user_id),
      payload: acceptPayload(),
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ action_id: adult_action_id, action_status: 'accepted' });

    // No guardian consent row should exist for the adult provider.
    const guardianRows = await db
      .select()
      .from(consentRecordTable)
      .where(
        and(
          eq(consentRecordTable.userId, adult_provider_user_id),
          eq(consentRecordTable.source, 'guardian'),
        ),
      );
    expect(guardianRows).toHaveLength(0);
  });

  it('mixed batch [guardian-blocked accept, non-gated reject] in ONE call -> each item reported per-item; the trailing item still commits and is not swallowed by a batch-wide HTTP status', async () => {
    if (!providerGated) {
      // eslint-disable-next-line no-console
      console.warn(`u18_update_action_status: ${NETWORK}/${PROVIDER_DOMAIN} is not guardian-gated; skipped.`);
      return;
    }
    // One caller, two of its actions: the accept is guardian-gated and has no
    // code, the reject is not gated. Each entry is reported on its own and the
    // reject still commits.
    const gated_action_id = await performApply(
      seeker_raw_key,
      seeker_item_id,
      minor_provider_item_id,
    );
    const other_action_id = await performApply(
      seeker_raw_key,
      seeker_item_id,
      minor_provider_item_id,
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/actions/status-changes',
      headers: ownerHeaders(minor_provider_user_id),
      payload: [
        {
          action_id: gated_action_id,
          action_status: 'accepted',
          consent: { acknowledged: true, version: CONSENT_VERSION },
          // no guardian_otp -> blocked
        },
        {
          action_id: other_action_id,
          action_status: 'rejected',
        },
      ],
    });

    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.summary).toEqual({ total: 2, succeeded: 1, failed: 1 });
    expect(body.results[0]).toMatchObject({
      index: 0,
      status: 'error',
      code: 'guardian_otp_required',
    });
    expect(body.results[1]).toMatchObject({
      index: 1,
      status: 'success',
      action_id: other_action_id,
      action_status: 'rejected',
    });

    // The blocked item must not have advanced.
    const [gatedRow] = await db
      .select({
        action_status: itemActionsTable.action_status,
        update_count: itemActionsTable.update_count,
      })
      .from(itemActionsTable)
      .where(eq(itemActionsTable.action_id, gated_action_id))
      .limit(1);
    expect(gatedRow).toMatchObject({ action_status: 'created', update_count: 0 });

    // The other item did commit.
    const [otherRow] = await db
      .select({
        action_status: itemActionsTable.action_status,
        update_count: itemActionsTable.update_count,
      })
      .from(itemActionsTable)
      .where(eq(itemActionsTable.action_id, other_action_id))
      .limit(1);
    expect(otherRow).toMatchObject({ action_status: 'rejected', update_count: 1 });
  });
});

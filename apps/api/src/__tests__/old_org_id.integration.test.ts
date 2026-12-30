/**
 * A service call that sends an aggregator's old organisation id, through the
 * participant, account and consent record routes and against Postgres: it
 * reaches, and creates for, the one coordinator that id stood for.
 *
 *   pnpm --filter api test:integration src/__tests__/old_org_id.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { eq, inArray } from 'drizzle-orm';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';
import { generateMinimalItemState, resolveBindings, type ResolvedBinding } from '@/routes/v1/__tests__/integration_helpers';

// No Keycloak here: the participant's realm identity is reported as created.
vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const ORG = randomUUID();
const COORDINATOR_A = randomUUID();
const COORDINATOR_B = randomUUID();
const OLD_ID_A = `org_old_a_${run}`;
const OLD_ID_B = `org_old_b_${run}`;
const OLD_ID_UNMATCHED = `org_old_unmatched_${run}`;
const SERVICE_ORG = `org_${randomUUID()}`;
const SERVICE_USER = randomUUID();
const RAW_KEY = `sk_signals_${randomBytes(24).toString('hex')}`;

describeIf('old organisation id (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let auth: typeof import('@api/db/postgres/schema/auth');
  let database: typeof import('@dpg/database');
  let accounts: typeof import('@/services/accounts/account_store');
  let binding: ResolvedBinding;
  const people: string[] = [];
  const actionIds: string[] = [];

  const onboard = async (oldId: string) => {
    const phone = `+9199${randomInt(10_000_000, 99_999_999)}`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers: { 'x-api-key': RAW_KEY, 'x-acting-org-id': oldId },
      payload: {
        phone_number: phone,
        name: 'Integration Person',
        age: 30,
        compliance: ['user_terms', 'user_privacy', 'profile_creation'].map((key) => ({ key, value: true })),
        channel: 'voice',
        source_id: `old_org_id_${run}`,
        network: binding.network,
        domain: binding.domain,
        item_type: binding.item_type,
        item_state: generateMinimalItemState(binding.schema),
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const userId: string = res.json().user_id;
    people.push(userId);
    const itemId: string = res.json().items[0].item_id;
    return { phone, userId, itemId };
  };

  const lookUp = (phone: string, headers: Record<string, string>) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/admin/participant?phone_number=${encodeURIComponent(phone)}`,
      headers: { 'x-api-key': RAW_KEY, ...headers },
    });

  const itemIdsOf = (res: Awaited<ReturnType<typeof lookUp>>): string[] => {
    expect(res.statusCode, res.body).toBe(200);
    return res.json().items.map((item: { item_id: string }) => item.item_id);
  };

  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, headers: Record<string, string>, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { 'x-api-key': RAW_KEY, ...headers },
      ...(payload === undefined ? {} : { payload }),
    });

  /** What a refused call must leave as it was: the account row and its consent. */
  const stateOf = async (userId: string) => {
    const { consent_record } = await import('@api/db/postgres/schema');
    return {
      account: await accounts.findAccountById(userId),
      consents: (await db.select().from(consent_record).where(eq(consent_record.userId, userId))).length,
    };
  };

  const accountWrite = (phone: string) => ({
    phone_number: phone,
    name: 'Integration Person',
    age: 41,
    compliance: ['user_terms', 'user_privacy'].map((key) => ({ key, value: true })),
    channel: 'voice',
    source_id: `old_org_id_${run}`,
    network: binding.network,
    domain: binding.domain,
  });

  beforeAll(async () => {
    db = (await import('@api/db/postgres/drizzle_config')).db;
    auth = await import('@api/db/postgres/schema/auth');
    database = await import('@dpg/database');
    accounts = await import('@/services/accounts/account_store');
    const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
    binding = (await resolveBindings()).primary;

    const oldOrg = (id: string, coordinatorId: string | null) => ({
      id,
      slug: id,
      name: 'old aggregator row',
      type: 'aggregator',
      metadata:
        coordinatorId === null
          ? null
          : JSON.stringify({ aggregator_org_id: ORG, aggregator_coordinator_id: coordinatorId }),
      createdAt: new Date(),
    });
    await db.insert(auth.organization).values([
      { id: SERVICE_ORG, slug: `old-org-id-${run}`, name: 'old id service', type: 'network_service', createdAt: new Date() },
      oldOrg(OLD_ID_A, COORDINATOR_A),
      oldOrg(OLD_ID_B, COORDINATOR_B),
      oldOrg(OLD_ID_UNMATCHED, null),
    ]);
    await seedAccount(SERVICE_USER, { accountType: 'service' });
    await db.insert(auth.member).values({
      id: `mem_${run}`,
      organizationId: SERVICE_ORG,
      userId: SERVICE_USER,
      role: 'service',
      createdAt: new Date(),
    });
    // Gives the service a membership in the old organisation: `include_actions` requires one.
    await db.insert(auth.member).values({
      id: `mem_old_a_${run}`,
      organizationId: OLD_ID_A,
      userId: SERVICE_USER,
      role: 'service',
      createdAt: new Date(),
    });
    await db.insert(auth.apikey).values({
      id: `key_${run}`,
      name: `old-org-id-${run}`,
      key: createHash('sha256').update(RAW_KEY).digest('base64url'),
      userId: SERVICE_USER,
      referenceId: SERVICE_USER,
      configId: 'default',
      start: RAW_KEY.slice(0, 6),
      prefix: 'sk_signals_',
      enabled: true,
      rateLimitEnabled: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const { admin_routes } = await import('@/routes/v1/admin/admin_routes');
    await app.register(admin_routes, { prefix: '/api/v1/admin' });
    const accounts_routes = (await import('@/routes/v1/accounts/accounts_routes')).default;
    await app.register(accounts_routes, { prefix: '/api/v1/accounts', legacy: true });
    const consent_records_routes = (await import('@/routes/v1/consent_records/consent_records_routes')).default;
    await app.register(consent_records_routes, { prefix: '/api/v1/consent-records' });
    await app.ready();
  });

  afterAll(async () => {
    if (actionIds.length > 0) {
      await db.delete(database.item_actions).where(inArray(database.item_actions.action_id, actionIds));
    }
    if (people.length > 0) {
      const { consent_record } = await import('@api/db/postgres/schema');
      await deleteConsentRecords(inArray(consent_record.userId, people));
      await db.delete(database.items).where(inArray(database.items.created_by, people));
    }
    await Promise.all([...people, SERVICE_USER].map((id) => accounts.deleteAccount(id)));
    await db
      .delete(auth.organization)
      .where(inArray(auth.organization.id, [SERVICE_ORG, OLD_ID_A, OLD_ID_B, OLD_ID_UNMATCHED]));
    await app?.close();
  });

  it("creates for, and reaches, only the old id's own coordinator", async () => {
    const a = await onboard(OLD_ID_A);
    const b = await onboard(OLD_ID_B);

    const [profile] = await db
      .select({ org: database.items.custodian_org_id, coordinator: database.items.custodian_coordinator_id })
      .from(database.items)
      .where(eq(database.items.item_id, a.itemId));
    expect(profile).toEqual({ org: ORG, coordinator: COORDINATOR_A });
    expect(await accounts.findAccountById(a.userId)).toMatchObject({
      onboardedByOrgId: ORG,
      onboardedByCoordinatorId: COORDINATOR_A,
      onboardedByDefault: false,
    });

    const asOldA = { 'x-acting-org-id': OLD_ID_A };
    expect(itemIdsOf(await lookUp(a.phone, asOldA))).toEqual([a.itemId]);
    expect(itemIdsOf(await lookUp(b.phone, asOldA))).toEqual([]);
    expect(itemIdsOf(await lookUp(b.phone, { ...asOldA, 'x-acting-coordinator-id': COORDINATOR_B }))).toEqual([]);
    // The new ids reach the same profile.
    expect(
      itemIdsOf(await lookUp(a.phone, { 'x-acting-org-id': ORG, 'x-acting-coordinator-id': COORDINATOR_A })),
    ).toEqual([a.itemId]);
  });

  it.each([
    ['no coordinator header', {}],
    ["the other coordinator's header", { 'x-acting-coordinator-id': COORDINATOR_B }],
  ])("does not reach an account another coordinator brought in: %s", async (_case, extra) => {
    const b = await onboard(OLD_ID_B);
    const asOldA = { 'x-acting-org-id': OLD_ID_A, ...extra };
    const before = await stateOf(b.userId);
    expect(before.consents).toBeGreaterThan(0);

    const unrelated = await lookUp(b.phone, { 'x-acting-org-id': randomUUID(), 'x-acting-coordinator-id': COORDINATOR_B });
    const read = await lookUp(b.phone, asOldA);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toEqual(unrelated.json());

    const write = await call('POST', '/admin/participant', asOldA, accountWrite(b.phone));
    expect(write.statusCode, write.body).toBe(200);
    expect(write.json()).toMatchObject({ owned_elsewhere: true, items: [] });

    expect((await call('GET', `/accounts/${b.userId}`, asOldA)).statusCode).toBe(404);
    const patch = await call('PATCH', `/accounts/${b.userId}`, { ...asOldA, 'if-match': '*' }, { age: 42 });
    expect(patch.statusCode, patch.body).toBe(404);

    expect((await call('GET', `/consent-records?account_id=${b.userId}`, asOldA)).statusCode).toBe(404);
    const consent = await call('POST', '/consent-records', asOldA, {
      account_id: b.userId,
      network: binding.network,
      category: 'platform_terms',
      version: 1,
    });
    expect(consent.statusCode, consent.body).toBe(404);

    expect(await stateOf(b.userId)).toEqual(before);
  });

  it("reaches the account of the old id's own person on the same calls", async () => {
    const a = await onboard(OLD_ID_A);
    const asOldA = { 'x-acting-org-id': OLD_ID_A };

    const read = await lookUp(a.phone, asOldA);
    const unrelated = await lookUp(a.phone, { 'x-acting-org-id': randomUUID(), 'x-acting-coordinator-id': COORDINATOR_A });
    expect(read.json().compliance).not.toEqual(unrelated.json().compliance);

    const write = await call('POST', '/admin/participant', asOldA, accountWrite(a.phone));
    expect(write.statusCode, write.body).toBe(200);
    expect(write.json().owned_elsewhere).not.toBe(true);
    expect((await accounts.findAccountById(a.userId))?.age).toBe(41);

    expect((await call('GET', `/accounts/${a.userId}`, asOldA)).statusCode).toBe(200);
    const patch = await call('PATCH', `/accounts/${a.userId}`, { ...asOldA, 'if-match': '*' }, { age: 42 });
    expect(patch.statusCode, patch.body).toBe(200);
    expect((await accounts.findAccountById(a.userId))?.age).toBe(42);

    const records = await call('GET', `/consent-records?account_id=${a.userId}`, asOldA);
    expect(records.statusCode, records.body).toBe(200);
    const consent = await call('POST', '/consent-records', asOldA, {
      account_id: a.userId,
      network: binding.network,
      category: 'platform_terms',
      version: 1,
    });
    expect([200, 201], consent.body).toContain(consent.statusCode);
  });

  it("returns the requests of the old id's own coordinator's profile only", async () => {
    const a = await onboard(OLD_ID_A);
    const profile = (item_id: string, coordinator: string) => ({
      item_network: binding.network,
      item_domain: binding.domain,
      item_type: binding.item_type,
      item_id,
      item_instance_url: 'http://source.local',
      item_schema_url: 'http://source.local/schema',
      item_state: generateMinimalItemState(binding.schema),
      item_locations: [],
      created_by: a.userId,
      custodian_org_id: ORG,
      custodian_coordinator_id: coordinator,
      lifecycle_status: 'live',
    });
    const { itemId: counterpartyId } = await onboard(OLD_ID_B);
    // The same person's other profile, held by coordinator B.
    const otherItemId = randomUUID();
    await db.insert(database.items).values(profile(otherItemId, COORDINATOR_B));

    await database.ensureActionPartition(db, binding.network, 'connect');
    const request = async (sourceId: string, targetId: string) => {
      const action_id = randomUUID();
      await db.insert(database.item_actions).values({
        action_id,
        action_type: 'connect',
        partition_network: binding.network,
        action_status: 'created',
        source_item_network: binding.network,
        source_item_domain: binding.domain,
        source_item_type: binding.item_type,
        source_item_id: sourceId,
        source_item_instance_url: 'http://source.local',
        source_item_owner: a.userId,
        target_item_network: binding.network,
        target_item_domain: binding.domain,
        target_item_type: binding.item_type,
        target_item_id: targetId,
        target_item_instance_url: 'http://source.local',
        target_item_owner: a.userId,
        performed_by_org_id: ORG,
        performed_by_coordinator_id: COORDINATOR_B,
      });
      actionIds.push(action_id);
      return action_id;
    };
    const sent = await request(a.itemId, counterpartyId);
    const received = await request(counterpartyId, a.itemId);
    const otherSent = await request(otherItemId, counterpartyId);
    const otherReceived = await request(counterpartyId, otherItemId);

    const withRequests = (headers: Record<string, string>) =>
      call('GET', `/admin/participant?phone_number=${encodeURIComponent(a.phone)}&include_actions=true`, headers);

    const extras: Record<string, string>[] = [{}, { 'x-acting-coordinator-id': COORDINATOR_B }];
    for (const extra of extras) {
      const res = await withRequests({ 'x-acting-org-id': OLD_ID_A, ...extra });
      expect(itemIdsOf(res)).toEqual([a.itemId]);
      const ids = res.json().items[0].actions.map((action: { action_id: string }) => action.action_id);
      expect(ids.sort()).toEqual([sent, received].sort());
      expect(res.body).not.toContain(otherSent);
      expect(res.body).not.toContain(otherReceived);
      expect(res.body).not.toContain('performed_by');
      expect(res.body).not.toContain(COORDINATOR_B);
      expect(res.headers.deprecation).toBeDefined();
      expect(res.headers.sunset).toBe('Sun, 28 Mar 2027 00:00:00 GMT');
    }

    const plain = await lookUp(a.phone, { 'x-acting-org-id': OLD_ID_A });
    expect(itemIdsOf(plain)).toEqual([a.itemId]);
    expect(plain.json().items[0]).not.toHaveProperty('actions');
    expect(plain.headers).not.toHaveProperty('deprecation');
    expect(plain.headers).not.toHaveProperty('sunset');

    // The service account is not a member of coordinator B's old organisation.
    const refused = await withRequests({ 'x-acting-org-id': OLD_ID_B });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe('ACTING_ORG_NOT_MEMBER');
  });

  it('refuses an old id that has no new ids', async () => {
    const res = await lookUp('+919900000000', { 'x-acting-org-id': OLD_ID_UNMATCHED });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
  });
});

/**
 * The coordinator recorded on a person (`users.onboarded_by_coordinator_id`)
 * and on a request (`item_actions.performed_by_coordinator_id`), through the
 * routes and against Postgres.
 *
 *   pnpm --filter api test:integration src/__tests__/recorded_coordinator.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { eq, inArray } from 'drizzle-orm';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';
import {
  consentAck,
  generateMinimalItemState,
  resolveBindings,
  resolveInteractionConsent,
  type ResolvedBinding,
} from '@/routes/v1/__tests__/integration_helpers';

// No Keycloak here: the participant's realm identity is reported as created.
vi.mock('@/services/auth/participant_identity', () => ({
  createParticipantKeycloakIdentity: vi.fn(async () => ({ ok: true, created: true })),
  resetParticipantIdentityState: vi.fn(),
}));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const AGGREGATOR = randomUUID();
const COORDINATOR = randomUUID();
const OTHER_COORDINATOR = randomUUID();
const DEFAULT = { org_id: randomUUID(), coordinator_id: randomUUID() };
const SERVICE_ORG = `org_${randomUUID()}`;
const SERVICE_USER = randomUUID();
const RAW_KEY = `sk_signals_${randomBytes(24).toString('hex')}`;

describeIf('recorded coordinator (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let auth: typeof import('@api/db/postgres/schema/auth');
  let database: typeof import('@dpg/database');
  let accounts: typeof import('@/services/accounts/account_store');
  let moveCustodian: typeof import('@/services/items/move_custodian').moveCustodian;
  let source: ResolvedBinding;
  let target: ResolvedBinding;
  let actionType = '';
  let consentRequired = false;
  let targetItemId = '';
  const people: string[] = [];

  const asCoordinator = { 'x-api-key': RAW_KEY, 'x-acting-org-id': AGGREGATOR, 'x-acting-coordinator-id': COORDINATOR };
  const asNetworkService = { 'x-api-key': RAW_KEY, 'x-acting-org-id': SERVICE_ORG };

  const onboard = async (headers: Record<string, string>, binding: ResolvedBinding) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/participant',
      headers,
      payload: {
        phone_number: `+9199${randomInt(10_000_000, 99_999_999)}`,
        name: 'Integration Person',
        age: 30,
        compliance: ['user_terms', 'user_privacy', 'profile_creation'].map((key) => ({ key, value: true })),
        channel: 'voice',
        source_id: `recorded_coordinator_${run}`,
        network: binding.network,
        domain: binding.domain,
        item_type: binding.item_type,
        item_state: generateMinimalItemState(binding.schema),
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('coordinator');
    const userId: string = res.json().user_id;
    people.push(userId);
    const itemId: string = res.json().items[0].item_id;
    return { userId, itemId };
  };

  const request = async (headers: Record<string, string>, person: { userId: string; itemId: string }) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/action/perform',
      headers,
      payload: {
        action_type: actionType,
        source_item: {
          item_network: source.network,
          item_domain: source.domain,
          item_type: source.item_type,
          item_id: person.itemId,
        },
        target_item: {
          item_network: target.network,
          item_domain: target.domain,
          item_type: target.item_type,
          item_id: targetItemId,
          item_instance_url: `http://localhost:${process.env.API_PORT ?? 2742}`,
        },
        acting_as_user_id: person.userId,
        ...(consentRequired ? { consent: consentAck() } : {}),
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.body).not.toContain('coordinator');
    const [row] = await db
      .select()
      .from(database.item_actions)
      .where(eq(database.item_actions.action_id, res.json().results[0].action_id));
    return row;
  };

  beforeAll(async () => {
    db = (await import('@api/db/postgres/drizzle_config')).db;
    auth = await import('@api/db/postgres/schema/auth');
    database = await import('@dpg/database');
    accounts = await import('@/services/accounts/account_store');
    ({ moveCustodian } = await import('@/services/items/move_custodian'));
    const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
    const { apiConfig } = await import('@/config');

    const bindings = await resolveBindings();
    if (bindings.secondary === null) throw new Error('SERVED_DOMAINS must name two bindings of one network');
    source = bindings.primary;
    target = bindings.secondary;
    apiConfig.default_aggregators = new Map([[`${source.network}/${source.domain}`, DEFAULT]]);

    const { getNetworkConfigById } = await import('@/network_configs');
    for (const candidate of Object.keys((await getNetworkConfigById(target.network)).actions ?? {})) {
      const consent = await resolveInteractionConsent({
        actionType: candidate,
        fromNetwork: source.network,
        fromDomain: source.domain,
        fromItemType: source.item_type,
        toNetwork: target.network,
        toDomain: target.domain,
        toItemType: target.item_type,
      });
      if (consent === null) continue;
      actionType = candidate;
      consentRequired = consent.reveals_pii_on_status.length > 0;
      break;
    }

    await db.insert(auth.organization).values({
      id: SERVICE_ORG,
      slug: `recorded-${run}`,
      name: 'recorded coordinator service',
      type: 'network_service',
      createdAt: new Date(),
    });
    await seedAccount(SERVICE_USER, { accountType: 'service' });
    await db.insert(auth.member).values({
      id: `mem_${run}`,
      organizationId: SERVICE_ORG,
      userId: SERVICE_USER,
      role: 'service',
      createdAt: new Date(),
    });
    await db.insert(auth.apikey).values({
      id: `key_${run}`,
      name: `recorded-${run}`,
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
    await app.register((await import('@/routes/v1/action/action_routes')).default, { prefix: '/api/v1/action' });
    await app.register((await import('@/routes/v1/network/network_routes')).default, { prefix: '/api/v1/network' });
    // A request is sent on to this instance's own /network/action/perform.
    await app.listen({ port: Number(process.env.API_PORT ?? 2742), host: '127.0.0.1' });

    targetItemId = (await onboard(asCoordinator, target)).itemId;
  });

  afterAll(async () => {
    if (people.length > 0) {
      const { consent_record } = await import('@api/db/postgres/schema');
      await deleteConsentRecords(inArray(consent_record.userId, people));
      await db.delete(database.item_actions).where(inArray(database.item_actions.source_item_owner, people));
      await db.delete(database.items).where(inArray(database.items.created_by, people));
    }
    await Promise.all([...people, SERVICE_USER].map((id) => accounts.deleteAccount(id)));
    await db.delete(auth.organization).where(eq(auth.organization.id, SERVICE_ORG));
    await app?.close();
  });

  it('a coordinator is recorded on the person they add and the request they make, and stays after the profile moves', async () => {
    const person = await onboard(asCoordinator, source);
    const recorded = { onboardedByOrgId: AGGREGATOR, onboardedByCoordinatorId: COORDINATOR, onboardedByDefault: false };
    expect(await accounts.findAccountById(person.userId)).toMatchObject(recorded);

    const action = await request(asCoordinator, person);
    expect(action).toMatchObject({ performed_by_org_id: AGGREGATOR, performed_by_coordinator_id: COORDINATOR });

    const moved = await moveCustodian(
      {
        item_network: source.network,
        item_domain: source.domain,
        item_type: source.item_type,
        item_id: person.itemId,
        to_org_id: AGGREGATOR,
        to_coordinator_id: OTHER_COORDINATOR,
      },
      'service:integration-test',
    );
    expect(moved.kind).toBe('moved');
    expect(await accounts.findAccountById(person.userId)).toMatchObject(recorded);
    const [after] = await db
      .select({ coordinator: database.item_actions.performed_by_coordinator_id })
      .from(database.item_actions)
      .where(eq(database.item_actions.source_item_id, person.itemId));
    expect(after?.coordinator).toBe(COORDINATOR);
  });

  it("a network service records the default aggregator's coordinator on the person, and none on the request", async () => {
    const person = await onboard(asNetworkService, source);
    expect(await accounts.findAccountById(person.userId)).toMatchObject({
      onboardedByOrgId: DEFAULT.org_id,
      onboardedByCoordinatorId: DEFAULT.coordinator_id,
      onboardedByDefault: true,
    });

    const action = await request(asNetworkService, person);
    expect(action).toMatchObject({ performed_by_org_id: SERVICE_ORG, performed_by_coordinator_id: null });
  });
});

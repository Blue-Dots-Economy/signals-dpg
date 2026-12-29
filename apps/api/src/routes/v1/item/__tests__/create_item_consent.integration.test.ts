/**
 * Phase 3 Task 1 — integration test for profile_creation consent recording
 * on POST /api/v1/items (signals-dpg#1105 moved it off /item/create).
 *
 * Scenarios:
 *   1. Create item WITH consent: { category: 'profile_creation', version: 1 }
 *      → 201 AND a consent_record row (level:'item', consentCategory:'profile_creation',
 *        itemId = returned id, source:'profile').
 *   2. Create item WITHOUT consent
 *      → 201 AND no consent_record row for that item.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm db:init:api
 *   pnpm --filter api test:integration create_item
 *
 * Skip condition: if POSTGRES_URL/POSTGRES_USER is unset the suite is
 * describe.skip'd so CI without a live DB stays green.
 */

import { deleteAccount, findAccountById } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { generateMinimalItemState, resolveBindings } from '../../__tests__/integration_helpers';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

// Auth is stubbed: a header names the signed-in owner, so POST /items sees an
// owner session without Keycloak. Consent recording is what this suite checks.
vi.mock('@api/plugins/auth/auth_middleware', () => {
  const stub = async (request: FastifyRequest) => {
    const id = request.headers['x-test-user'];
    if (typeof id === 'string') Object.assign(request, { user: { id, email: `${id}@example.test`, name: 'T', role: 'user' } });
  };
  return { auth_middleware: stub, auth_middleware_if_enabled: stub };
});
vi.mock('@/middleware/acting_org_optional', () => ({ acting_org_preHandler_optional: async () => undefined }));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const can_run = Boolean(pg_url);
const skip_reason = !pg_url
  ? 'POSTGRES_URL / POSTGRES_USER not set — skipping integration suite'
  : '';

const describeIf = can_run ? describe : describe.skip;

describeIf(`profile_creation consent recorded on item create (integration)${
  can_run ? '' : ` — ${skip_reason}`
}`, () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let authSchema: typeof import('../../../../../db/postgres/schema/auth.js');
  let consentRecordTable: typeof import('@api/db/postgres/schema').consent_record;
  let itemsTable: typeof import('@dpg/database').items;

  const listen_port = Number(process.env.API_PORT ?? 2742);

  const test_user_id = randomUUID();
  const user_email = `create-item-consent-int-${Date.now()}@signals.local`;

  let served_network: string;
  let served_domain: string;
  let served_item_type: string;
  let item_state: Record<string, unknown>;

  const created_item_ids: string[] = [];
  const seeded_org_ids: string[] = [];

  beforeAll(async () => {
    const drizzle_mod = await import('@api/db/postgres/drizzle_config');
    const auth_mod = await import('../../../../../db/postgres/schema/auth.js');
    const api_schema_mod = await import('@api/db/postgres/schema');
    const database_pkg = await import('@dpg/database');

    db = drizzle_mod.db;
    authSchema = auth_mod;
    consentRecordTable = api_schema_mod.consent_record;
    itemsTable = database_pkg.items;

    const bindings = await resolveBindings();
    served_network = bindings.primary.network;
    served_domain = bindings.primary.domain;
    served_item_type = bindings.primary.item_type;
    item_state = generateMinimalItemState(bindings.primary.schema);

    const items_routes_mod = await import('../../item/items_routes.js');

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(items_routes_mod.default, { prefix: '/api/v1/items' });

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

    await seedAccount(test_user_id, { accountType: 'participant', email: user_email, name: `create-item-consent-int-${Date.now()}`, account: { age: 30 } });
  });

  // Each test starts with no profile, so the live limit never holds one in draft.
  beforeEach(async () => {
    if (db) await db.delete(itemsTable).where(eq(itemsTable.created_by, test_user_id));
  });

  afterAll(async () => {
    try {
      if (created_item_ids.length > 0) {
        await deleteConsentRecords(eq(consentRecordTable.userId, test_user_id));
        await db
          .delete(itemsTable)
          .where(inArray(itemsTable.item_id, created_item_ids));
      }
      await deleteAccount(test_user_id);
      if (seeded_org_ids.length > 0) {
        await db.delete(authSchema.organization).where(inArray(authSchema.organization.id, seeded_org_ids));
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('create_item consent integration test cleanup failed:', err);
    }
    if (app) await app.close();
  });

  it("a same-domain self create keeps the custodian of the person's newest profile and records the domain (#1062)", async () => {
    const orgId = `org_${randomUUID()}`;
    await db.insert(authSchema.organization).values({
      id: orgId,
      name: `create-item custodian ${orgId}`,
      slug: `create-item-custodian-${orgId}`,
      createdAt: new Date(),
      type: 'aggregator',
    });
    seeded_org_ids.push(orgId);
    const [held] = await db
      .insert(itemsTable)
      .values({
        item_network: served_network,
        item_domain: served_domain,
        item_type: served_item_type,
        item_instance_url: 'http://x',
        item_schema_url: 'http://x/schema',
        created_by: test_user_id,
        custodian_org_id: orgId,
        lifecycle_status: 'live',
      })
      .returning({ item_id: itemsTable.item_id });
    if (!held) throw new Error('seed insert returned no row');
    created_item_ids.push(held.item_id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: { 'x-test-user': test_user_id, 'content-type': 'application/json' },
      payload: {
        item_network: served_network,
        item_domain: served_domain,
        item_type: served_item_type,
        item_state,
        consent: { category: 'profile_creation', version: 1 },
      },
    });

    expect(res.statusCode).toBe(201);
    const { item_id } = res.json() as { item_id: string };
    created_item_ids.push(item_id);
    const [row] = await db
      .select({ custodian: itemsTable.custodian_org_id })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, item_id));
    expect(row?.custodian).toBe(orgId);
    const account = await findAccountById(test_user_id);
    expect(account?.domains).toContain(served_domain);
  });

  it('create with consent → 201 and consent_record row exists', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: {
        'x-test-user': test_user_id,
        'content-type': 'application/json',
      },
      payload: {
        item_network: served_network,
        item_domain: served_domain,
        item_type: served_item_type,
        item_state,
        consent: { category: 'profile_creation', version: 1 },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json() as { item_id: string; item_type: string };
    expect(typeof body.item_id).toBe('string');
    created_item_ids.push(body.item_id);

    const rows = await db
      .select()
      .from(consentRecordTable)
      .where(eq(consentRecordTable.itemId, body.item_id));

    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.level).toBe('item');
    expect(row.consentCategory).toBe('profile_creation');
    expect(row.itemId).toBe(body.item_id);
    expect(row.source).toBe('profile');
    expect(row.userId).toBe(test_user_id);
    expect(row.documentVersion).toBe(1);
    expect(row.network).toBe(served_network);
  });

  it('create with consent + complete required fields → item promoted live', async () => {
    // Regression guard (#275 gated `live` on consent but never wired the
    // create-with-consent path to promote): a self-create that supplies consent
    // AND satisfies all required fields must land `live`, not stuck `draft`.
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: {
        'x-test-user': test_user_id,
        'content-type': 'application/json',
      },
      payload: {
        item_network: served_network,
        item_domain: served_domain,
        item_type: served_item_type,
        item_state,
        consent: { category: 'profile_creation', version: 1 },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json() as { item_id: string };
    created_item_ids.push(body.item_id);

    const [item] = await db
      .select({ lifecycle_status: itemsTable.lifecycle_status })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, body.item_id));

    expect(item?.lifecycle_status).toBe('live');
  });

  it('create with consent but INCOMPLETE required fields → stays draft (consent alone never forces live)', async () => {
    // Companion to the promotion guard: `live` requires required-complete AND
    // consent. Consent alone must never force `live` — an incomplete profile
    // stays `draft` even with a valid consent block. Locks the gate so a future
    // change can't accidentally promote on consent presence alone.
    const incomplete: Record<string, unknown> = { ...item_state };
    // Drop one required field so the completeness classifier fails.
    delete incomplete[Object.keys(incomplete)[0]];

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: {
        'x-test-user': test_user_id,
        'content-type': 'application/json',
      },
      payload: {
        item_network: served_network,
        item_domain: served_domain,
        item_type: served_item_type,
        item_state: incomplete,
        consent: { category: 'profile_creation', version: 1 },
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json() as { item_id: string };
    created_item_ids.push(body.item_id);

    const [item] = await db
      .select({ lifecycle_status: itemsTable.lifecycle_status })
      .from(itemsTable)
      .where(eq(itemsTable.item_id, body.item_id));

    expect(item?.lifecycle_status).toBe('draft');
  });

  it('self-create without consent → 422 consent_required (consent is configured)', async () => {
    // This api-key resolves to a non-admin user with no created_by, i.e. a
    // direct/self create. Since blue_dot configures a profile_creation
    // statement, consent is mandatory server-side (the admin on-behalf/bulk
    // path — which goes through /admin/participant, not this route — stays
    // exempt and is gated at first login).
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/items',
      headers: {
        'x-test-user': test_user_id,
        'content-type': 'application/json',
      },
      payload: {
        item_network: served_network,
        item_domain: served_domain,
        item_type: served_item_type,
        item_state,
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'consent_required' });
  });
});

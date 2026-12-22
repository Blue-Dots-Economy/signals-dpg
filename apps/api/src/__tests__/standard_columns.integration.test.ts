/**
 * signals-dpg#1093: the real routes stamp `updated_by` and bump `version` on
 * items and item_actions. Auth is stubbed (a header names the caller) so the
 * suite runs without Keycloak; everything below the route is real.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/__tests__/standard_columns.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { eq, sql } from 'drizzle-orm';

vi.mock('@api/plugins/auth/auth_middleware', () => {
  const stub = async (request: FastifyRequest) => {
    const id = request.headers['x-test-user'];
    if (typeof id === 'string') Object.assign(request, { user: { id, email: `${id}@example.test`, name: 'T', role: 'user' } });
  };
  return { auth_middleware: stub, auth_middleware_if_enabled: stub };
});
vi.mock('@/middleware/acting_org_optional', () => ({ acting_org_preHandler_optional: async () => undefined }));
vi.mock('@/utils/notificationClient', () => ({ getNotificationClient: () => undefined }));
vi.mock('@/utils/publish_item_event', () => ({ publishItemEvent: async () => undefined }));

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const NETWORK = 'blue_dot';
const SEEKER = { domain: 'seeker', type: 'profile_1.0' };
const PROVIDER = { domain: 'provider', type: 'job_posting_1.0' };

describeIf('standard columns on real writes (integration)', () => {
  let app: FastifyInstance;
  let db: typeof import('@api/db/postgres/drizzle_config').db;
  let dbmod: typeof import('@dpg/database');
  const seekerOwner = randomUUID();
  const providerOwner = randomUUID();
  const accountIds = [seekerOwner, providerOwner];
  const itemIds: string[] = [];
  let actionId: string;

  const insertItem = async (owner: string, side: { domain: string; type: string }, instanceUrl: string) => {
    const r = await db.execute<{ item_id: string }>(sql`
      INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, lifecycle_status)
      VALUES (${NETWORK}, ${side.domain}, ${side.type}, ${instanceUrl}, 'http://x/schema', ${owner}, 'live')
      RETURNING item_id`);
    const id = r.rows[0]?.item_id;
    if (!id) throw new Error('item insert returned no id');
    itemIds.push(id);
    return id;
  };

  beforeAll(async () => {
    ({ db } = await import('@api/db/postgres/drizzle_config'));
    dbmod = await import('@dpg/database');
    const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
    const { getCurrentApiBaseUrl } = await import('@/config');
    const { item_lifecycle } = await import('@/routes/v1/item/lifecycle');
    const { update_action_status } = await import('@/routes/v1/action/update_action_status');

    for (const id of accountIds) await seedAccount(id, { accountType: 'participant' });
    await dbmod.ensureItemPartition(db, NETWORK, SEEKER.domain);
    await dbmod.ensureItemPartition(db, NETWORK, PROVIDER.domain);
    await dbmod.ensureActionPartition(db, NETWORK, 'apply');

    const url = getCurrentApiBaseUrl();
    const seekerItem = await insertItem(seekerOwner, SEEKER, url);
    const providerItem = await insertItem(providerOwner, PROVIDER, url);
    const a = await db.execute<{ action_id: string }>(sql`
      INSERT INTO item_actions (partition_network, action_type, action_status, update_count,
        source_item_network, source_item_domain, source_item_type, source_item_id, source_item_instance_url, source_item_owner,
        target_item_network, target_item_domain, target_item_type, target_item_id, target_item_instance_url, target_item_owner,
        created_at, updated_at)
      VALUES (${NETWORK}, 'apply', 'created', 0,
        ${NETWORK}, ${SEEKER.domain}, ${SEEKER.type}, ${seekerItem}, ${url}, ${seekerOwner},
        ${NETWORK}, ${PROVIDER.domain}, ${PROVIDER.type}, ${providerItem}, ${url}, ${providerOwner},
        now(), now())
      RETURNING action_id`);
    const id = a.rows[0]?.action_id;
    if (!id) throw new Error('action insert returned no id');
    actionId = id;

    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(item_lifecycle, { prefix: '/item' });
    await app.register(update_action_status, { prefix: '/action' });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    if (actionId) await db.execute(sql`DELETE FROM action_events WHERE action_id = ${actionId}`);
    if (actionId) await db.execute(sql`DELETE FROM item_actions WHERE action_id = ${actionId}`);
    for (const id of itemIds) await db.execute(sql`DELETE FROM items WHERE item_id = ${id}`);
    for (const id of accountIds) await db.execute(sql`DELETE FROM users WHERE id = ${id}`);
  });

  it('pause stamps the owner as updated_by and bumps the item version by one', async () => {
    const itemId = itemIds[1] ?? '';
    const [before] = await db.select({ version: dbmod.items.version }).from(dbmod.items).where(eq(dbmod.items.item_id, itemId));
    const res = await app.inject({
      method: 'POST',
      url: '/item/lifecycle',
      headers: { 'x-test-user': providerOwner },
      payload: { item_id: itemId, action: 'pause' },
    });
    expect(res.statusCode, res.body).toBe(200);
    const [after] = await db
      .select({ status: dbmod.items.lifecycle_status, updatedBy: dbmod.items.updated_by, version: dbmod.items.version })
      .from(dbmod.items)
      .where(eq(dbmod.items.item_id, itemId));
    expect(after).toEqual({ status: 'paused', updatedBy: `account:${providerOwner}`, version: (before?.version ?? 0) + 1 });
  });

  it('a status update stamps the caller as updated_by and bumps the action version by one', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/action/update-status',
      headers: { 'x-test-user': seekerOwner },
      payload: [{ action_id: actionId, action_status: 'cancelled', remarks: 'no longer looking' }],
    });
    expect(res.statusCode, res.body).toBe(200);
    const [row] = await db
      .select({ status: dbmod.item_actions.action_status, updatedBy: dbmod.item_actions.updated_by, version: dbmod.item_actions.version })
      .from(dbmod.item_actions)
      .where(eq(dbmod.item_actions.action_id, actionId));
    expect(row).toEqual({ status: 'cancelled', updatedBy: `account:${seekerOwner}`, version: 2 });
  });
});

/**
 * Migration 0022 + `ensureActionPartition`: the item_actions target foreign key
 * lives on local network partitions only. A local action still cascades with
 * its target item; an action on a copy of another exchange's record (partition
 * named by that exchange's id, created with `targetForeignKey: false`) survives
 * the copy's deletion.
 *
 * Runs with `pnpm --filter api test:integration` against a migrated database;
 * skips when POSTGRES_URL / POSTGRES_USER is unset.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { ensureActionPartition, ensureItemPartition } from '@dpg/database';

const can_run = Boolean(process.env.POSTGRES_URL ?? process.env.POSTGRES_USER);
const describeIf = can_run ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const LOCAL = `fklocal${suffix}`;
const COPY = `fkcopy${suffix}`;
const DOMAIN = 'd1';
const TYPE = 'profile_1.0';
const ACTION = 'apply';
const OWNER = `fk-owner-${suffix}`;

async function insertItem(network: string): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, created_by, lifecycle_status)
    VALUES (${network}, ${DOMAIN}, ${TYPE}, ${id}, 'http://b.example', 'http://b.example/schema', ${OWNER}, 'live')`);
  return id;
}

async function insertAction(network: string, targetId: string): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`
    INSERT INTO item_actions (partition_network, action_type, action_id, action_status,
      source_item_network, source_item_domain, source_item_type, source_item_id, source_item_instance_url,
      target_item_network, target_item_domain, target_item_type, target_item_id, target_item_instance_url)
    VALUES (${network}, ${ACTION}, ${id}, 'requested',
      ${LOCAL}, ${DOMAIN}, ${TYPE}, ${randomUUID()}, 'http://a.example',
      ${network}, ${DOMAIN}, ${TYPE}, ${targetId}, 'http://b.example')`);
  return id;
}

async function actionCount(network: string, actionId: string): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS n FROM item_actions
    WHERE partition_network = ${network} AND action_type = ${ACTION} AND action_id = ${actionId}`);
  return Number((result.rows[0] as { n: number }).n);
}

async function targetKeys(network: string): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS n FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = ${`a_p_${network}`} AND c.contype = 'f' AND c.conname LIKE '%_target_fk'`);
  return Number((result.rows[0] as { n: number }).n);
}

describeIf('item_actions target foreign key per local partition (0022)', () => {
  beforeAll(async () => {
    await db.execute(sql`
      INSERT INTO "user" (id, name, email_verified, created_at, updated_at)
      VALUES (${OWNER}, 'FK test', false, now(), now()) ON CONFLICT (id) DO NOTHING`);
    await ensureItemPartition(db, LOCAL, DOMAIN);
    await ensureItemPartition(db, COPY, DOMAIN);
    await ensureActionPartition(db, LOCAL, ACTION);
    await ensureActionPartition(db, COPY, ACTION, { targetForeignKey: false });
  });

  afterAll(async () => {
    await db.execute(sql.raw(`DROP TABLE IF EXISTS a_p_${LOCAL}, a_p_${COPY}, i_p_${LOCAL}, i_p_${COPY} CASCADE`));
    await db.execute(sql`DELETE FROM "user" WHERE id = ${OWNER}`);
  });

  it('the parent table has no target foreign key', async () => {
    const result = await db.execute(sql`
      SELECT count(*)::int AS n FROM pg_constraint
      WHERE conrelid = 'item_actions'::regclass AND conname = 'item_actions_target_item_fk'`);
    expect(Number((result.rows[0] as { n: number }).n)).toBe(0);
  });

  it('a local partition gets the key once, however often it is ensured', async () => {
    await ensureActionPartition(db, LOCAL, ACTION);
    await ensureActionPartition(db, LOCAL, 'connect');
    expect(await targetKeys(LOCAL)).toBe(1);
  });

  it('a partition of another exchange gets no key', async () => {
    expect(await targetKeys(COPY)).toBe(0);
  });

  it('a local action is deleted with its target item', async () => {
    const target = await insertItem(LOCAL);
    const action = await insertAction(LOCAL, target);
    await db.execute(sql`DELETE FROM items WHERE item_network = ${LOCAL} AND item_id = ${target}`);
    expect(await actionCount(LOCAL, action)).toBe(0);
  });

  it('a local action cannot point at a missing item', async () => {
    await expect(insertAction(LOCAL, randomUUID())).rejects.toThrow();
  });

  it('an action on a copy survives the copy being deleted', async () => {
    const copy = await insertItem(COPY);
    const action = await insertAction(COPY, copy);
    await db.execute(sql`DELETE FROM items WHERE item_network = ${COPY} AND item_id = ${copy}`);
    expect(await actionCount(COPY, action)).toBe(1);
  });
});

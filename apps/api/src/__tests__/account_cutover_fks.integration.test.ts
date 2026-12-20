import { afterAll, describe, expect, it } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { users } from '@api/db/postgres/schema';
import { ensureItemPartition, ensureActionPartition } from '@dpg/database';

const by = { createdBy: 'service:test', updatedBy: 'service:test' };
const network = `fknet${Date.now()}`;
const domain = 'fkdomain';
const userIds: string[] = [];

afterAll(async () => {
  await db.execute(sql`DELETE FROM item_actions WHERE partition_network = ${network}`);
  await db.execute(sql`DELETE FROM items WHERE item_network = ${network}`);
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
});

describe('item creator columns (integration)', () => {
  it('accepts an item and an action whose creator exists only in users', async () => {
    await ensureItemPartition(db, network, domain);
    const [svc] = await db.insert(users).values({ ...by, accountType: 'service' }).returning();
    if (!svc) throw new Error('insert returned no row');
    userIds.push(svc.id);
    await db.execute(sql`
      INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by)
      VALUES (${network}, ${domain}, 'profile_1.0', 'http://x', 'http://x/schema', ${svc.id})
    `);
    const found = await db.execute(
      sql`SELECT item_id FROM items WHERE item_network = ${network} AND created_by = ${svc.id}`,
    );
    expect(found.rows).toHaveLength(1);
    const itemId = found.rows[0]?.item_id;

    await ensureActionPartition(db, network, 'apply');
    await db.execute(sql`
      INSERT INTO item_actions (
        partition_network, action_type, action_status,
        source_item_network, source_item_domain, source_item_type, source_item_id, source_item_instance_url,
        target_item_network, target_item_domain, target_item_type, target_item_id, target_item_instance_url,
        performed_by_service_user_id)
      VALUES (${network}, 'apply', 'pending',
        ${network}, ${domain}, 'profile_1.0', ${itemId}, 'http://x',
        ${network}, ${domain}, 'profile_1.0', ${itemId}, 'http://x',
        ${svc.id})
    `);
    const acted = await db.execute(
      sql`SELECT 1 FROM item_actions WHERE partition_network = ${network} AND performed_by_service_user_id = ${svc.id}`,
    );
    expect(acted.rows).toHaveLength(1);
  });

  it('has no foreign key from items or item_actions to user', async () => {
    await ensureItemPartition(db, network, domain);
    await ensureActionPartition(db, network, 'apply');
    const res = await db.execute(sql`
      SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
      WHERE contype = 'f' AND confrelid = '"user"'::regclass
        AND (conrelid::regclass::text ~ '^(items|item_actions)$'
             OR conrelid IN (SELECT inhrelid FROM pg_inherits
                             WHERE inhparent IN ('items'::regclass, 'item_actions'::regclass)))
    `);
    expect(res.rows).toEqual([]);
  });
});

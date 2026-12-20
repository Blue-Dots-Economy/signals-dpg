import { afterAll, describe, expect, it } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { users } from '@api/db/postgres/schema';
import { ensureItemPartition, ensureActionPartition } from '@dpg/database';

const by = { createdBy: 'service:test', updatedBy: 'service:test' };
const network = `fknet${Date.now()}`;
const domain = 'fkdomain';
const userIds: string[] = [];
const memberIds: string[] = [];
const apikeyIds: string[] = [];
const orgIds: string[] = [];

afterAll(async () => {
  if (apikeyIds.length) await db.execute(sql`DELETE FROM apikey WHERE id IN (${sql.join(apikeyIds.map((i) => sql`${i}`), sql`, `)})`);
  if (memberIds.length) await db.execute(sql`DELETE FROM member WHERE id IN (${sql.join(memberIds.map((i) => sql`${i}`), sql`, `)})`);
  if (orgIds.length) await db.execute(sql`DELETE FROM organization WHERE id IN (${sql.join(orgIds.map((i) => sql`${i}`), sql`, `)})`);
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

describe('member and apikey user columns (integration)', () => {
  it('accepts member and apikey rows for an account that exists only in users', async () => {
    const [acct] = await db.insert(users).values({ ...by, accountType: 'service' }).returning();
    if (!acct) throw new Error('insert returned no row');
    userIds.push(acct.id);
    const tag = `fk${Date.now()}`;
    memberIds.push(`m-${tag}`);
    apikeyIds.push(`k-${tag}`);
    await db.execute(sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${`o-${tag}`}, 'fk org', ${`o-${tag}`}, now())
    `);
    orgIds.push(`o-${tag}`);
    await db.execute(sql`
      INSERT INTO member (id, organization_id, user_id, created_at)
      VALUES (${`m-${tag}`}, ${`o-${tag}`}, ${acct.id}, now())
    `);
    await db.execute(sql`
      INSERT INTO apikey (id, reference_id, key, user_id, created_at, updated_at)
      VALUES (${`k-${tag}`}, ${acct.id}, ${`hash-${tag}`}, ${acct.id}, now(), now())
    `);
    const m = await db.execute(sql`SELECT 1 FROM member WHERE user_id = ${acct.id}`);
    const k = await db.execute(sql`SELECT 1 FROM apikey WHERE user_id = ${acct.id}`);
    expect(m.rows).toHaveLength(1);
    expect(k.rows).toHaveLength(1);
  });

  it('has no foreign key from member or apikey to user', async () => {
    const res = await db.execute(sql`
      SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
      WHERE contype = 'f' AND confrelid = '"user"'::regclass
        AND conrelid IN ('member'::regclass, 'apikey'::regclass)
    `);
    expect(res.rows).toEqual([]);
  });
});

import { afterAll, describe, expect, it } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { users } from '@api/db/postgres/schema';
import { ensureItemPartition } from '@dpg/database';

const by = { createdBy: 'service:test', updatedBy: 'service:test' };
const network = `fknet${Date.now()}`;
const domain = 'fkdomain';
const userIds: string[] = [];
const orgIds: string[] = [];

const ACCOUNT_COLUMNS = [
  'action_events.source_item_owner',
  'action_events.target_item_owner',
  'apikey.user_id',
  'consent_record.user_id',
  'item_actions.performed_by_service_user_id',
  'item_actions.source_item_owner',
  'item_actions.target_item_owner',
  'item_metrics.owner_user_id',
  'items.created_by',
  'member.user_id',
  'minor_guardian.user_id',
  'pii_reveal_audit.revealed_item_owner',
  'pii_reveal_audit.viewer_user_id',
];

afterAll(async () => {
  await db.execute(sql`DELETE FROM items WHERE item_network = ${network}`);
  if (orgIds.length) await db.execute(sql`DELETE FROM organization WHERE id IN (${sql.join(orgIds.map((i) => sql`${i}`), sql`, `)})`);
  if (userIds.length) await db.delete(users).where(inArray(users.id, userIds));
});

async function newAccount(): Promise<string> {
  const [acct] = await db.insert(users).values({ ...by, accountType: 'service' }).returning();
  if (!acct) throw new Error('insert returned no row');
  userIds.push(acct.id);
  return acct.id;
}

function pgCode(err: unknown): unknown {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if ('code' in e && typeof e.code === 'string') return e.code;
  }
  return undefined;
}

describe('account-id columns after the cut-over (integration)', () => {
  it('the old "user" table is gone', async () => {
    const res = await db.execute(sql`SELECT to_regclass('"user"') IS NULL AS gone`);
    expect(res.rows[0]?.gone).toBe(true);
  });

  it('all 13 account-id columns are uuid', async () => {
    const res = await db.execute(sql`
      SELECT table_name || '.' || column_name AS col, data_type FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name || '.' || column_name IN (${sql.join(ACCOUNT_COLUMNS.map((c) => sql`${c}`), sql`, `)})
       ORDER BY 1`);
    expect(res.rows).toEqual(ACCOUNT_COLUMNS.map((col) => ({ col, data_type: 'uuid' })));
  });

  it('9 account columns reference users (plus the consent ledger\'s actor): member/apikey cascade, the rest block the delete; owner columns have none', async () => {
    const res = await db.execute(sql`
      SELECT c.conrelid::regclass::text || '.' || a.attname AS col, c.confdeltype AS on_delete
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass
         AND c.conrelid::regclass::text IN ('items','item_actions','action_events','member','apikey',
             'consent_record','minor_guardian','pii_reveal_audit','item_metrics')
         AND c.conparentid = 0
       ORDER BY 1`);
    expect(res.rows).toEqual([
      { col: 'apikey.user_id', on_delete: 'c' },
      { col: 'consent_record.actor_account_id', on_delete: 'a' },
      { col: 'consent_record.user_id', on_delete: 'a' },
      { col: 'item_actions.performed_by_service_user_id', on_delete: 'a' },
      { col: 'item_metrics.owner_user_id', on_delete: 'a' },
      { col: 'items.created_by', on_delete: 'a' },
      { col: 'member.user_id', on_delete: 'c' },
      { col: 'minor_guardian.user_id', on_delete: 'a' },
      { col: 'pii_reveal_audit.revealed_item_owner', on_delete: 'a' },
      { col: 'pii_reveal_audit.viewer_user_id', on_delete: 'a' },
    ]);
  });

  it('deleting an account removes its member and apikey rows', async () => {
    const acct = await newAccount();
    const tag = `fk${Date.now()}`;
    orgIds.push(`o-${tag}`);
    await db.execute(sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${`o-${tag}`}, 'fk org', ${`o-${tag}`}, now())`);
    await db.execute(sql`INSERT INTO member (id, organization_id, user_id, created_at) VALUES (${`m-${tag}`}, ${`o-${tag}`}, ${acct}, now())`);
    await db.execute(sql`
      INSERT INTO apikey (id, reference_id, key, user_id, created_at, updated_at)
      VALUES (${`k-${tag}`}, ${acct}, ${`hash-${tag}`}, ${acct}, now(), now())`);

    await db.delete(users).where(inArray(users.id, [acct]));

    const left = await db.execute(sql`
      SELECT (SELECT count(*)::int FROM member WHERE id = ${`m-${tag}`})
           + (SELECT count(*)::int FROM apikey WHERE id = ${`k-${tag}`}) AS n`);
    expect(left.rows[0]?.n).toBe(0);
  });

  it('deleting an account that owns an item fails with 23503', async () => {
    await ensureItemPartition(db, network, domain);
    const acct = await newAccount();
    await db.execute(sql`
      INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by)
      VALUES (${network}, ${domain}, 'profile_1.0', 'http://x', 'http://x/schema', ${acct})`);

    const err = await db.delete(users).where(inArray(users.id, [acct])).then(
      () => null,
      (e: unknown) => e,
    );
    expect(pgCode(err)).toBe('23503');
  });
});

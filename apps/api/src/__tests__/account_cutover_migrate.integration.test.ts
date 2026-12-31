/**
 * The deploy migrate step with the account copy between its two phases
 * (signals-dpg#1044). Each case gets its own throwaway database, created here
 * and dropped after, so the old-instance state can be seeded with the real
 * migrations. Needs a superuser connection (POSTGRES_URL, or the POSTGRES_*
 * parts) to a server with the vector and postgis extensions available.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { phoneLookupHash } from '@dpg/auth';
import { ensureActionPartition, ensureItemPartition, SYSTEM_USER_ID } from '@dpg/database';
import { HOLD_BEFORE_TAG, runMigrations } from '../../scripts/migrate.mjs';
import { copyAccounts } from '../../scripts/account_cutover/run.mjs';

const adminUrl =
  process.env.POSTGRES_URL ??
  `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.POSTGRES_HOST ?? '127.0.0.1'}:${process.env.POSTGRES_PORT ?? '5432'}/${process.env.POSTGRES_DB}`;
// The key vitest.setup.ts guarantees, so @dpg/auth hashes match the copy's.
const piiKey = process.env.SIGNALS_PII_KEY ?? '';
const network = 'cutnet';
const domain = 'cutdom';
const created: string[] = [];

function urlFor(database: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function newDatabase(): Promise<string> {
  const name = `acct_cutover_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await withClient(adminUrl, (c) => c.query(`CREATE DATABASE ${name}`));
  created.push(name);
  const url = urlFor(name);
  await withClient(url, async (c) => {
    await c.query('CREATE EXTENSION IF NOT EXISTS vector');
    await c.query('CREATE EXTENSION IF NOT EXISTS postgis');
  });
  return url;
}

afterAll(async () => {
  await withClient(adminUrl, async (c) => {
    for (const name of created) await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
});

/** A database at the schema the copy runs against: every migration before the hold. */
async function oldInstance(): Promise<string> {
  const url = await newDatabase();
  await runMigrations({ url, stopBefore: HOLD_BEFORE_TAG });
  return url;
}

async function addUser(c: pg.Client, id: string, fields: { phone?: string; email?: string } = {}): Promise<void> {
  await c.query(
    `INSERT INTO "user" (id, name, email, phone_number, email_verified, created_at, updated_at)
     VALUES ($1, 'Test Person', $2, $3, false, now(), now())`,
    [id, fields.email ?? null, fields.phone ?? null],
  );
}

async function addConsent(c: pg.Client, userId: string): Promise<void> {
  await c.query(
    `INSERT INTO consent_record (level, consent_category, user_id, network, document_version, source, accepted_at)
     VALUES ('account', 'terms', $1, $2, 1, 'self', now())`,
    [userId, network],
  );
}

async function addItemAndAction(c: pg.Client, owner: string, service: string): Promise<string> {
  const db = drizzle(c);
  await ensureItemPartition(db, network, domain);
  await ensureActionPartition(db, network, 'connect');
  const { rows } = await c.query<{ item_id: string }>(
    `INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by)
     VALUES ($1, $2, 'profile_1.0', 'http://x', 'http://x/schema', $3) RETURNING item_id`,
    [network, domain, owner],
  );
  const itemId = rows[0]?.item_id;
  if (!itemId) throw new Error('item insert returned no id');
  await c.query(
    `INSERT INTO item_actions (partition_network, action_type, action_status,
       source_item_network, source_item_domain, source_item_type, source_item_id, source_item_instance_url, source_item_owner,
       target_item_network, target_item_domain, target_item_type, target_item_id, target_item_instance_url, target_item_owner,
       performed_by_service_user_id)
     VALUES ($1, 'connect', 'pending', $1, $2, 'profile_1.0', $3, 'http://x', $4, $1, $2, 'profile_1.0', $3, 'http://x', $4, $5)`,
    [network, domain, itemId, owner, service],
  );
  return itemId;
}

async function refusal(url: string, opts: { withKey: boolean } = { withKey: true }): Promise<Error> {
  const err = await runMigrations({ url, piiKey: opts.withKey ? piiKey : undefined }).then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error('expected the migrate step to refuse');
  if (err.name !== 'AccountCopyRefused') throw err;
  expect(err.name).toBe('AccountCopyRefused');
  return err;
}

async function scalar(url: string, query: string): Promise<unknown> {
  return withClient(url, async (c) => {
    const { rows } = await c.query<{ v: unknown }>(query);
    return rows[0]?.v;
  });
}

describe('account copy inside the migrate step (integration)', () => {
  it('fresh install: no key, no users → migrations complete, with the system account copies belong to', async () => {
    const url = await newDatabase();
    await expect(runMigrations({ url })).resolves.toBeUndefined();
    expect(await scalar(url, `SELECT string_agg(id::text || ' ' || account_type::text, ',') AS v FROM users`)).toBe(
      `${SYSTEM_USER_ID} service`,
    );
  });

  it('exchange release first: the old system user and the copies it owns move to the system account', async () => {
    const url = await oldInstance();
    const person = randomUUID();
    const exchange = 'exchange-b.local';
    // What the exchange release's own 0023_items_copies and one publish left behind.
    await withClient(url, async (c) => {
      await c.query('ALTER TABLE items ADD COLUMN expires_at timestamptz');
      await addUser(c, 'system');
      await addUser(c, person, { phone: '+919800000009' });
      await addItemAndAction(c, person, person);
      await ensureItemPartition(drizzle(c), exchange, domain);
      await c.query(
        `INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, expires_at)
         VALUES ($1, $2, 'profile_1.0', 'http://b', 'http://b/schema', 'system', now() + interval '1 hour')`,
        [exchange, domain],
      );
    });

    await runMigrations({ url, piiKey });

    await withClient(url, async (c) => {
      const owners = await c.query(
        `SELECT i.item_network, u.id::text, u.account_type::text, u.contact_id, i.expires_at IS NOT NULL AS expires
           FROM items i JOIN users u ON u.id = i.created_by ORDER BY i.item_network`,
      );
      expect(owners.rows).toEqual([
        { item_network: network, id: person, account_type: 'participant', contact_id: expect.any(String), expires: false },
        { item_network: exchange, id: SYSTEM_USER_ID, account_type: 'service', contact_id: null, expires: true },
      ]);
    });
    await expect(runMigrations({ url, piiKey })).resolves.toBeUndefined();
  });

  it('old instance: every account gets users/user_identities rows, ids equal old ids minus usr_', async () => {
    const url = await oldInstance();
    const person = randomUUID();
    const serviceUuid = randomUUID();
    const service = `usr_${serviceUuid}`;
    await withClient(url, async (c) => {
      await addUser(c, person, { phone: '+919800000001' });
      await addUser(c, service);
      await c.query(`INSERT INTO organization (id, name, created_at) VALUES ('org_cut', 'Org', now())`);
      await c.query(
        `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1', 'org_cut', $1, 'service', now())`,
        [service],
      );
      await c.query(
        `INSERT INTO apikey (id, reference_id, user_id, key, created_at, updated_at) VALUES ('k1', $1, $1, 'h', now(), now())`,
        [service],
      );
      await c.query(
        `INSERT INTO apikey (id, reference_id, key, created_at, updated_at) VALUES ('k2', 'org_cut', 'h2', now(), now())`,
      );
      await addConsent(c, person);
      const itemId = await addItemAndAction(c, person, service);
      await c.query(
        `INSERT INTO item_metrics (item_id, item_network, item_domain, item_type, owner_user_id, display_name, last_computed_at)
         VALUES ($1, $2, $3, 'profile_1.0', $4, 'n', now())`,
        [itemId, network, domain, person],
      );
    });

    await runMigrations({ url, piiKey });

    await withClient(url, async (c) => {
      const accounts = await c.query<{ id: string; account_type: string }>(
        `SELECT id::text, account_type::text FROM users WHERE id <> '${SYSTEM_USER_ID}' ORDER BY account_type`,
      );
      expect(accounts.rows).toEqual([
        { id: person, account_type: 'participant' },
        { id: serviceUuid, account_type: 'service' },
      ]);
      const identities = await c.query<{ subject: string; user_id: string }>(
        `SELECT subject, user_id::text FROM user_identities ORDER BY subject`,
      );
      expect(identities.rows).toEqual(
        [
          { subject: person, user_id: person },
          { subject: service, user_id: serviceUuid },
        ].sort((a, b) => a.subject.localeCompare(b.subject)),
      );
      const strips = await c.query(
        `SELECT (SELECT user_id::text FROM member) AS member,
                (SELECT user_id::text FROM apikey WHERE id = 'k1') AS key_user,
                (SELECT reference_id FROM apikey WHERE id = 'k1') AS key_ref,
                (SELECT reference_id FROM apikey WHERE id = 'k2') AS org_ref,
                (SELECT performed_by_service_user_id::text FROM item_actions) AS performer,
                (SELECT created_by::text FROM items) AS creator`,
      );
      expect(strips.rows[0]).toEqual({
        member: serviceUuid,
        key_user: serviceUuid,
        key_ref: serviceUuid,
        org_ref: 'org_cut',
        performer: serviceUuid,
        creator: person,
      });
    });
  });

  it('blocked user (phone already has a contact) → refused naming the id, nothing copied', async () => {
    const url = await oldInstance();
    const phone = '+919800000002';
    const user = randomUUID();
    await withClient(url, async (c) => {
      await c.query(
        `INSERT INTO contact (id, phone_enc, phone_hash, created_by, updated_by) VALUES ($1, 'v1:x', $2, 'service:test', 'service:test')`,
        [randomUUID(), phoneLookupHash(phone)],
      );
      await addUser(c, user, { phone });
    });

    const err = await refusal(url);
    expect(err.message).toContain('phone_already_has_contact');
    expect(err.message).toContain(user);
    expect(await scalar(url, `SELECT to_regclass('"user"') IS NOT NULL AS v`)).toBe(true);
    expect(await scalar(url, `SELECT count(*)::int AS v FROM users`)).toBe(0);
  });

  it('orphan consent_record.user_id → refused with "consent_record.user_id: 1"', async () => {
    const url = await oldInstance();
    await withClient(url, async (c) => {
      await addUser(c, randomUUID(), { phone: '+919800000003' });
      await addConsent(c, randomUUID());
    });

    const err = await refusal(url);
    expect(err.message).toContain('consent_record.user_id: 1');
    expect(await scalar(url, `SELECT count(*)::int AS v FROM users`)).toBe(0);
  });

  it('non-uuid item_actions.source_item_owner → refused', async () => {
    const url = await oldInstance();
    const person = randomUUID();
    await withClient(url, async (c) => {
      await addUser(c, person, { phone: '+919800000004' });
      await addItemAndAction(c, person, person);
      await c.query(`UPDATE item_actions SET source_item_owner = 'remote-owner-7'`);
    });

    const err = await refusal(url);
    expect(err.message).toContain('item_actions.source_item_owner: 1');
    expect(err.message).toContain('remote-owner-7');
  });

  it('re-run after success → no-op', async () => {
    const url = await oldInstance();
    const service = `usr_${randomUUID()}`;
    await withClient(url, async (c) => {
      await addUser(c, randomUUID(), { phone: '+919800000005' });
      await addUser(c, service);
      await c.query(`INSERT INTO organization (id, name, created_at) VALUES ('org_cut', 'Org', now())`);
      await c.query(
        `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1', 'org_cut', $1, 'service', now())`,
        [service],
      );
    });
    await runMigrations({ url, piiKey });

    const log: string[] = [];
    await runMigrations({ url, piiKey, log: (m) => log.push(m) });
    expect(log.join('\n')).not.toContain('usr_ stripped');
    expect(log).toContain('  no "user" table: nothing to copy');
    expect(await scalar(url, `SELECT count(*)::int AS v FROM users WHERE id <> '${SYSTEM_USER_ID}'`)).toBe(2);
    expect(await scalar(url, `SELECT count(*)::int AS v FROM user_identities`)).toBe(2);
  });

  it('an upper-case uuid → refused, and the message says it is about case', async () => {
    const url = await oldInstance();
    const person = randomUUID();
    await withClient(url, async (c) => {
      await addUser(c, person, { phone: '+919800000008' });
      await addConsent(c, person.toUpperCase());
    });

    const err = await refusal(url);
    expect(err.message).toContain('consent_record.user_id: 1');
    expect(err.message).toContain('upper case');
  });

  it('users to copy but no key → refused, message names SIGNALS_PII_KEY', async () => {
    const url = await oldInstance();
    await withClient(url, (c) => addUser(c, randomUUID(), { phone: '+919800000006' }));

    const err = await refusal(url, { withKey: false });
    expect(err.message).toContain('SIGNALS_PII_KEY');
    expect(await scalar(url, `SELECT count(*)::int AS v FROM users`)).toBe(0);
  });
});

/** Account-id columns still text, foreign keys to users and whether "user" exists. */
async function accountShape(url: string): Promise<{ textColumns: number; uuidColumns: number; fks: number; userTable: boolean }> {
  return withClient(url, async (c) => {
    const { rows } = await c.query<{ textColumns: number; uuidColumns: number; fks: number; userTable: boolean }>(`
      SELECT
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name || '.' || column_name = ANY($1::text[]) AND data_type = 'text') AS "textColumns",
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name || '.' || column_name = ANY($1::text[]) AND data_type = 'uuid') AS "uuidColumns",
        (SELECT count(*)::int FROM pg_constraint c
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
          WHERE c.contype = 'f' AND c.confrelid = to_regclass('users') AND c.conparentid = 0
            AND c.conrelid::regclass::text || '.' || a.attname = ANY($1::text[])) AS fks,
        to_regclass('"user"') IS NOT NULL AS "userTable"`,
      [ACCOUNT_COLUMNS],
    );
    const row = rows[0];
    if (!row) throw new Error('no row');
    return row;
  });
}

const ACCOUNT_COLUMNS = [
  'items.created_by',
  'item_actions.performed_by_service_user_id',
  'item_actions.source_item_owner',
  'item_actions.target_item_owner',
  'action_events.source_item_owner',
  'action_events.target_item_owner',
  'member.user_id',
  'apikey.user_id',
  'consent_record.user_id',
  'minor_guardian.user_id',
  'pii_reveal_audit.viewer_user_id',
  'pii_reveal_audit.revealed_item_owner',
  'item_metrics.owner_user_id',
];

describe('after the copy, phase 2 converts the columns (integration)', () => {
  it('fresh install: "user" gone, 13 account columns are uuid, 9 foreign keys to users exist', async () => {
    const url = await newDatabase();
    await runMigrations({ url });
    expect(await accountShape(url)).toEqual({ textColumns: 0, uuidColumns: 13, fks: 9, userTable: false });
  });

  it('old instance: phase 1 stops while the columns are text; after the run they are uuid and "user" is gone', async () => {
    const url = await oldInstance();
    expect(await accountShape(url)).toEqual({ textColumns: 13, uuidColumns: 0, fks: 0, userTable: true });
    const person = randomUUID();
    const service = `usr_${randomUUID()}`;
    await withClient(url, async (c) => {
      await addUser(c, person, { phone: '+919800000007' });
      await addUser(c, service);
      await c.query(`INSERT INTO organization (id, name, created_at) VALUES ('org_p2', 'Org', now())`);
      await c.query(
        `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m_p2', 'org_p2', $1, 'service', now())`,
        [service],
      );
      await addItemAndAction(c, person, service);
    });

    await runMigrations({ url, piiKey });

    expect(await accountShape(url)).toEqual({ textColumns: 0, uuidColumns: 13, fks: 9, userTable: false });
    expect(await scalar(url, `SELECT count(*)::int AS v FROM items WHERE created_by = '${person}'`)).toBe(1);
  });

  it('re-run of a fresh install → no-op', async () => {
    const url = await newDatabase();
    await runMigrations({ url });
    const log: string[] = [];
    await runMigrations({ url, log: (m) => log.push(m) });
    expect(log).toContain('  no "user" table: nothing to copy');
    expect(await accountShape(url)).toEqual({ textColumns: 0, uuidColumns: 13, fks: 9, userTable: false });
  });
});

/** The deploy's copy step alone, as an old instance that keeps serving would see it. */
async function copyOnly(url: string): Promise<void> {
  await withClient(url, (c) => copyAccounts(c, { piiKey }));
}

/** Phase 2 alone: every migration still pending, in one transaction. */
async function phaseTwo(url: string): Promise<unknown> {
  return withClient(url, (c) =>
    migrate(drizzle(c), { migrationsFolder: new URL('../../drizzle', import.meta.url).pathname }).then(
      () => null,
      (e: unknown) => e,
    ),
  );
}

function causeMessage(err: unknown): string {
  if (!(err instanceof Error)) throw new Error('expected phase 2 to fail');
  return err.cause instanceof Error ? `${err.message}\n${err.cause.message}` : err.message;
}

describe('"user" written after the copy (integration)', () => {
  it('a new "user" row stops phase 2, nothing is dropped, and a re-run copies it and converges', async () => {
    const url = await oldInstance();
    const person = randomUUID();
    const late = randomUUID();
    await withClient(url, (c) => addUser(c, person, { phone: '+919800000011' }));
    await copyOnly(url);
    await withClient(url, (c) => addUser(c, late, { phone: '+919800000012' }));

    const message = causeMessage(await phaseTwo(url));
    expect(message).toContain('1 "user" rows have no account');
    expect(message).toContain(late);
    expect(message).not.toContain('+919800000012');
    expect(await accountShape(url)).toEqual({ textColumns: 13, uuidColumns: 0, fks: 0, userTable: true });

    await runMigrations({ url, piiKey });

    expect(await accountShape(url)).toEqual({ textColumns: 0, uuidColumns: 13, fks: 9, userTable: false });
    expect(await scalar(url, `SELECT count(*)::int AS v FROM users WHERE id IN ('${person}', '${late}')`)).toBe(2);
    expect(
      await scalar(url, `SELECT count(*)::int AS v FROM (SELECT subject FROM user_identities GROUP BY subject HAVING count(*) > 1) d`),
    ).toBe(0);
  });

  it('the copy waits for an in-flight "user" write instead of copying around it', async () => {
    const url = await oldInstance();
    await withClient(url, (c) => addUser(c, randomUUID(), { phone: '+919800000014' }));
    await withClient(url, async (writer) => {
      await writer.query('BEGIN');
      await addUser(writer, randomUUID(), { phone: '+919800000015' });
      const err = await withClient(url, async (c) => {
        await c.query(`SET lock_timeout = '300ms'`);
        return copyAccounts(c, { piiKey }).then(() => null, (e: unknown) => e);
      });
      await writer.query('ROLLBACK');
      expect(err).toMatchObject({ code: '55P03' });
    });
    expect(await scalar(url, `SELECT count(*)::int AS v FROM users`)).toBe(0);
  });

  it('an edit to a copied "user" row stops phase 2 and names the account', async () => {
    const url = await oldInstance();
    const person = randomUUID();
    await withClient(url, (c) => addUser(c, person, { phone: '+919800000013' }));
    await copyOnly(url);
    await withClient(url, (c) =>
      c.query(`UPDATE "user" SET name = 'Renamed', updated_at = updated_at + interval '1 minute' WHERE id = $1`, [person]),
    );

    const message = causeMessage(await phaseTwo(url));
    expect(message).toContain('1 "user" rows changed after the copy');
    expect(message).toContain(person);
    expect(message).not.toContain('Renamed');
    expect(await accountShape(url)).toEqual({ textColumns: 13, uuidColumns: 0, fks: 0, userTable: true });
  });
});

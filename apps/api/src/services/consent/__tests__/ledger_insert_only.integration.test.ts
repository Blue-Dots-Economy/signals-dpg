/**
 * The deployed consent ledger refuses UPDATE, DELETE and TRUNCATE (#1061).
 * The trigger ships in a custom migration that the push-built test database
 * does not run, so this suite migrates its own throwaway database with the
 * deploy runner. Needs a superuser connection, as account_cutover_migrate does.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { runMigrations } from '../../../../scripts/migrate.mjs';

const adminUrl =
  process.env.POSTGRES_URL ??
  `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.POSTGRES_HOST ?? '127.0.0.1'}:${process.env.DATABASE_PORT ?? process.env.POSTGRES_PORT ?? '5432'}/${process.env.POSTGRES_DB}`;
const dbName = `consent_ledger_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
let client: pg.Client;

function urlFor(database: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

async function adminQuery(query: string): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(query);
  } finally {
    await admin.end();
  }
}

beforeAll(async () => {
  await adminQuery(`CREATE DATABASE ${dbName}`);
  client = new pg.Client({ connectionString: urlFor(dbName) });
  await client.connect();
  await client.query('CREATE EXTENSION IF NOT EXISTS vector');
  await client.query('CREATE EXTENSION IF NOT EXISTS postgis');
  await runMigrations({ url: urlFor(dbName), piiKey: process.env.SIGNALS_PII_KEY });
}, 120_000);

afterAll(async () => {
  await client?.end();
  await adminQuery(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
});

async function insertRow(): Promise<string> {
  const accountId = randomUUID();
  await client.query(
    `INSERT INTO users (id, account_type, created_by, updated_by) VALUES ($1, 'service', 'service:test', 'service:test')`,
    [accountId],
  );
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO consent_record (level, consent_category, user_id, network, document_version, source, accepted_at)
     VALUES ('user', 'terms', $1, 'blue_dot', 1, 'signup', now()) RETURNING id`,
    [accountId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('insert returned no id');
  return id;
}

async function refusal(query: string, params: unknown[] = []): Promise<string | undefined> {
  const err = await client.query(query, params).then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error(`expected "${query}" to be refused`);
  return 'code' in err && typeof err.code === 'string' ? err.code : undefined;
}

describe('consent_record is insert only', () => {
  it('accepts an insert with the new columns defaulted', async () => {
    const id = await insertRow();
    const { rows } = await client.query<{ decision: string; given_by: string }>(
      'SELECT decision, given_by FROM consent_record WHERE id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ decision: 'given', given_by: 'self' });
  });

  it('refuses an update', async () => {
    const id = await insertRow();
    expect(await refusal('UPDATE consent_record SET document_version = 2 WHERE id = $1', [id])).toBe('42501');
  });

  it('refuses a delete', async () => {
    const id = await insertRow();
    expect(await refusal('DELETE FROM consent_record WHERE id = $1', [id])).toBe('42501');
  });

  it('refuses a truncate', async () => {
    await insertRow();
    expect(await refusal('TRUNCATE consent_record CASCADE')).toBe('42501');
  });

  it('no longer has the one-row-per-item unique index', async () => {
    const { rows } = await client.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'consent_record_profile_creation_unique'`,
    );
    expect(rows).toHaveLength(0);
  });
});

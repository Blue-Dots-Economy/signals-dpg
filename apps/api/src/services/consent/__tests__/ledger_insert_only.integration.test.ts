/**
 * The consent ledger refuses UPDATE, DELETE and TRUNCATE (#1061). The trigger
 * ships in a custom migration, so this suite runs against the shared test
 * database, which is built by the deploy migrations (`pnpm db:init:api`
 * locally, the same runner in CI). Cleanup turns triggers off for its own
 * transaction only, as `consent_ledger_access.ts` does.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const url =
  process.env.POSTGRES_URL ??
  `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.POSTGRES_HOST ?? '127.0.0.1'}:${process.env.DATABASE_PORT ?? process.env.POSTGRES_PORT ?? '5432'}/${process.env.POSTGRES_DB}`;
let client: pg.Client;
const accountIds: string[] = [];
let triggers: string[] = [];

beforeAll(async () => {
  client = new pg.Client({ connectionString: url });
  await client.connect();
  // Without the triggers the TRUNCATE case below would empty a shared table.
  const { rows } = await client.query<{ tgname: string }>(
    `SELECT tgname FROM pg_trigger WHERE tgrelid = 'consent_record'::regclass AND NOT tgisinternal ORDER BY tgname`,
  );
  triggers = rows.map((r) => r.tgname);
  if (triggers.length === 0) {
    throw new Error('consent_record has no insert-only trigger: build the test database with `pnpm db:init:api`');
  }
});

afterAll(async () => {
  if (!client) return;
  if (accountIds.length > 0) {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    await client.query('DELETE FROM consent_record WHERE user_id = ANY($1::uuid[])', [accountIds]);
    await client.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [accountIds]);
    await client.query('COMMIT');
  }
  await client.end();
});

async function insertRow(): Promise<string> {
  const accountId = randomUUID();
  accountIds.push(accountId);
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
  it('has its insert-only triggers in the test database', () => {
    expect(triggers).toEqual(['consent_record_no_truncate', 'consent_record_no_update_delete']);
  });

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

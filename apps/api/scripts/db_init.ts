/**
 * Build the local database the way a deploy does: create the Postgres
 * extensions, then run the deploy migrations (scripts/migrate.mjs) over the
 * one Drizzle ledger in apps/api/drizzle/.
 *
 * The extensions are superuser-level. In deploy, common-services creates
 * them and the migrate runner only checks they are there; locally the dev
 * superuser creates them here. Everything else (declarative tables, the
 * partitioned items / actions / events tables, the custom migrations with
 * their triggers and comments) comes from the migrations, so a local
 * database matches a deployed one.
 *
 * Run from repo root: pnpm db:init:api
 * Run inside apps/api: pnpm db:init
 *
 * Idempotent: safe to re-run; it applies only the migrations not yet applied.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from 'pg';
import dotenv from 'dotenv';
import { runMigrations } from './migrate.mjs';

dotenv.config({ path: '../../.env' });

const pgUrl =
  process.env.POSTGRES_URL ??
  `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.POSTGRES_HOST ?? '127.0.0.1'}:${process.env.POSTGRES_PORT ?? process.env.DATABASE_PORT ?? '5432'}/${process.env.POSTGRES_DB}`;

const extensionsSql = resolve(
  import.meta.dirname,
  '../../../packages/database/src/utils/sql_scripts/extensions/extensions.sql'
);

const main = async () => {
  const maskedUrl = pgUrl.replace(/:[^:@/]+@/, ':***@');
  console.log(`db_init → ${maskedUrl}`);

  const client = new Client({ connectionString: pgUrl });
  await client.connect();
  try {
    process.stdout.write('  creating extensions... ');
    await client.query(await readFile(extensionsSql, 'utf8'));
    console.log('ok');
  } finally {
    await client.end();
  }

  await runMigrations({
    url: pgUrl,
    piiKey: process.env.SIGNALS_PII_KEY,
    log: (m) => console.log(`  ${m}`),
  });
  console.log('db_init complete.');
};

main().catch((err) => {
  console.error('db_init failed:', err);
  process.exit(1);
});

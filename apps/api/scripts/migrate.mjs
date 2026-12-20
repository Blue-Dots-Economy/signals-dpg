#!/usr/bin/env node
/**
 * Deploy migrate runner: applies the whole schema over one ledger
 * (apps/api/drizzle/). Prod-only deps (no drizzle-kit).
 * Steps: extension preflight → auto-baseline legacy DBs → migrations before
 * HOLD_BEFORE_TAG → account copy → the remaining migrations.
 * Run: pnpm --filter api db:migrate:deploy
 */
import { realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { copyAccounts } from './account_cutover/run.mjs';
import {
  ledgerPopulated,
  tableExists,
  readJournalEntries,
  seedLedger,
} from './drizzle_baseline.mjs';
import { checkParity } from './parity.mjs';

const { Client, Pool } = pg;

const drizzleDir = join(resolve(import.meta.dirname, '..'), 'drizzle');

/**
 * The first migration that needs the accounts copied (uuid casts, foreign keys
 * to users, DROP TABLE "user"). Until it is in the journal, phase 1 applies
 * every migration and the copy still runs after it.
 */
export const HOLD_BEFORE_TAG = '0032_account_ids_uuid';

// Extensions item_search needs; provisioned upstream (common-services), asserted here.
const REQUIRED_EXTENSIONS = ['vector', 'postgis'];

async function assertExtensions(client) {
  const { rows } = await client.query('SELECT extname FROM pg_extension');
  const present = new Set(rows.map((r) => r.extname));
  const missing = REQUIRED_EXTENSIONS.filter((e) => !present.has(e));
  if (missing.length > 0) {
    throw new Error(
      `required Postgres extension(s) missing: ${missing.join(', ')} — must be provisioned before migrate. Aborting.`
    );
  }
}

/** Applies the journal's migrations before `tag` (all of them when `tag` is not in the journal). */
async function migrateBefore(db, tag) {
  const entries = await readJournalEntries(drizzleDir);
  const at = entries.findIndex((e) => e.tag === tag);
  const all = readMigrationFiles({ migrationsFolder: drizzleDir });
  const slice = at === -1 ? all : all.slice(0, at);
  await db.dialect.migrate(slice, db.session, { migrationsFolder: drizzleDir });
}

/**
 * Runs the deploy migrate against `url`. `stopBefore` is for tests: apply only
 * the migrations before that tag and stop, leaving an old-instance schema.
 * @param {{ url: string, piiKey?: string, log?: (m: string) => void, stopBefore?: string }} opts
 */
export async function runMigrations({ url, piiKey, log = () => {}, stopBefore }) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    // 1. Extensions must be provisioned before migrate; fail loudly if not.
    log('[1/5] extension preflight');
    await assertExtensions(client);
    log(`  ok — ${REQUIRED_EXTENSIONS.join(', ')} present`);

    // 2. Legacy cutover: seed the ledger so migrate() skips already-present schema.
    log('[2/5] baseline check');
    const populated = await ledgerPopulated(client);
    if (populated) {
      log('  ledger present → normal incremental migrate');
    } else if (await tableExists(client, 'public', 'items')) {
      // Baseline only if the live schema matches the model — else abort, don't adopt drift.
      log('  existing schema, no ledger → parity check before baseline (cutover)');
      const { problems, messages } = await checkParity(client, drizzleDir);
      messages.forEach((m) => log(`    ${m}`));
      if (problems > 0) {
        throw new Error(
          `check_parity: ${problems} divergence(s) — refusing to baseline a drifted database. Reconcile first. Aborting.`
        );
      }
      // Seed ONLY the initial (declarative) migration. 0001+ are idempotent
      // (CREATE/ALTER ... IF NOT EXISTS), so letting them run self-heals a legacy
      // DB — no-ops on present objects, and applies genuine forward fixes (e.g.
      // a column a behind-schema legacy table is missing). Seeding them all would
      // skip those fixes.
      log('  parity OK → baselining the initial migration; 0001+ run idempotently');
      const [initial] = await readJournalEntries(drizzleDir);
      const { seeded } = await seedLedger(client, drizzleDir, {
        entries: [initial],
        log: (m) => log(`  ${m}`),
      });
      log(`  baseline: marked ${seeded} initial migration(s) as already-applied`);
    } else {
      log('  fresh database → migrator will create everything');
    }
  } finally {
    await client.end();
  }

  const pool = new Pool({ connectionString: url });
  try {
    const db = drizzle(pool);
    // 3. Everything the old "user" rows can still be read under.
    log(`[3/5] migrations before ${stopBefore ?? HOLD_BEFORE_TAG}`);
    await migrateBefore(db, stopBefore ?? HOLD_BEFORE_TAG);
    log('  ok');
    if (stopBefore) return;

    // 4. Copy accounts while the columns are text and "user" exists.
    log('[4/5] account copy');
    const copyClient = await pool.connect();
    try {
      await copyAccounts(copyClient, { piiKey, log: (m) => log(`  ${m}`) });
    } finally {
      copyClient.release();
    }

    // 5. The rest, in journal order, once each.
    log('[5/5] drizzle migrate()');
    await migrate(db, { migrationsFolder: drizzleDir });
    log('  ok');
  } finally {
    await pool.end();
  }
}

async function main() {
  // dotenv for local runs; in deploy the pod env is already set.
  try {
    const dotenv = (await import('dotenv')).default;
    dotenv.config({ path: resolve(import.meta.dirname, '../../../.env') });
  } catch {
    /* no dotenv — rely on process env */
  }

  // Guard: the fallback below defaults POSTGRES_HOST to 127.0.0.1, so a
  // postgres.enabled=false misconfig would silently dial localhost. The runtime
  // image has no shell, so this lives here rather than in the deploy Job. Unset
  // and empty both fail; skipped when POSTGRES_URL supplies the whole DSN.
  if (!process.env.POSTGRES_URL && !process.env.POSTGRES_HOST) {
    throw new Error(
      'POSTGRES_HOST is missing — refusing to fall back to 127.0.0.1. Set POSTGRES_HOST, or POSTGRES_URL for a full connection string.'
    );
  }

  const pgUrl =
    process.env.POSTGRES_URL ??
    `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.POSTGRES_HOST ?? '127.0.0.1'}:${process.env.POSTGRES_PORT ?? process.env.DATABASE_PORT ?? '5432'}/${process.env.POSTGRES_DB}`;

  const masked = pgUrl.replace(/:[^:@/]+@/, ':***@');
  console.log(`db:migrate:deploy → ${masked}`);
  await runMigrations({ url: pgUrl, piiKey: process.env.SIGNALS_PII_KEY, log: (m) => console.log(m) });
  console.log('db:migrate:deploy complete.');
}

/**
 * Whether `argv1` (the path node was started with) names the module at
 * `moduleUrl`. Compared after resolving symlinks, so a symlinked or relative
 * invocation still runs main() rather than exiting 0 having migrated nothing.
 */
export function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error('db:migrate:deploy failed:', err);
    process.exit(1);
  });
}

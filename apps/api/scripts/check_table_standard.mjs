#!/usr/bin/env node
/**
 * check_table_standard — hold the live schema to the table standard
 * (docs/standards/table-standard.md). Exit 1 on any violation not in the
 * baseline of apps/api/db/table-classes.json.
 *   node apps/api/scripts/check_table_standard.mjs [--write-baseline]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { checkTableStandard } from "./table_standard.mjs";

try {
  const dotenv = (await import("dotenv")).default;
  dotenv.config({ path: resolve(import.meta.dirname, "../../../.env") });
} catch {
  /* rely on process env */
}

const registryPath = resolve(import.meta.dirname, "../db/table-classes.json");
const pgUrl =
  process.env.POSTGRES_URL ??
  `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.POSTGRES_HOST ?? "127.0.0.1"}:${process.env.POSTGRES_PORT ?? process.env.DATABASE_PORT ?? "5432"}/${process.env.POSTGRES_DB}`;

export async function loadCatalog(client) {
  // One client runs one query at a time, so these are sequential.
  const tables = await client.query(`
      SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS comment,
             EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid) AS is_child
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')`);
  const columns = await client.query(`
      SELECT c.table_name, c.column_name, c.data_type, c.is_nullable = 'YES' AS nullable,
             col_description(format('%I.%I', c.table_schema, c.table_name)::regclass, c.ordinal_position) AS comment
      FROM information_schema.columns c
      WHERE c.table_schema = 'public'`);
  const fks = await client.query(`
      SELECT cl.relname AS table_name,
             array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint con
      JOIN pg_class cl ON cl.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
      WHERE con.contype = 'f' AND n.nspname = 'public'
      GROUP BY con.oid, cl.relname`);
  const indexes = await client.query(`
      SELECT t.relname AS table_name,
             array_agg(a.attname::text ORDER BY k.ord) AS leading_columns
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      -- Key columns only (INCLUDE columns don't serve lookups), up to the first
      -- expression column; partial indexes don't cover every FK lookup.
      WHERE n.nspname = 'public'
        AND ix.indpred IS NULL
        AND k.ord <= ix.indnkeyatts
        AND k.ord < COALESCE(
          (SELECT min(z.ord) FROM unnest(ix.indkey) WITH ORDINALITY AS z(attnum, ord)
           WHERE z.attnum = 0),
          ix.indnkeyatts + 1)
      GROUP BY ix.indexrelid, t.relname`);
  return {
    tables: tables.rows.map((r) => ({
      name: r.name,
      comment: r.comment,
      isPartitionChild: r.is_child,
    })),
    columns: columns.rows.map((r) => ({
      table: r.table_name,
      name: r.column_name,
      dataType: r.data_type,
      nullable: r.nullable,
      comment: r.comment,
    })),
    foreignKeys: fks.rows.map((r) => ({
      table: r.table_name,
      columns: r.columns,
    })),
    indexes: indexes.rows.map((r) => ({
      table: r.table_name,
      leadingColumns: r.leading_columns,
    })),
  };
}

async function main() {
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  const client = new pg.Client({ connectionString: pgUrl });
  await client.connect();
  try {
    const result = checkTableStandard(await loadCatalog(client), registry);
    if (process.argv.includes("--write-baseline")) {
      writeFileSync(
        registryPath,
        `${JSON.stringify({ ...registry, baseline: result.all }, null, 2)}\n`,
      );
      console.log(
        `check_table_standard: baseline written (${result.all.length} entries)`,
      );
      return;
    }
    result.stale.forEach((s) =>
      console.warn(`stale baseline entry (now fixed, remove it): ${s}`),
    );
    if (result.violations.length > 0) {
      result.violations.forEach((v) => console.error(`violation: ${v}`));
      console.error(
        `check_table_standard: ${result.violations.length} violation(s). See docs/standards/table-standard.md.`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      `check_table_standard: OK (${registry.baseline.length} baselined)`,
    );
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();

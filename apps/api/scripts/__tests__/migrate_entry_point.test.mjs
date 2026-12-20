import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { isEntryPoint } from '../migrate.mjs';

const migrateUrl = new URL('../migrate.mjs', import.meta.url).href;
const migratePath = fileURLToPath(migrateUrl);

test('the canonical path is the entry point', () => {
  assert.equal(isEntryPoint(migratePath, migrateUrl), true);
});

test('a relative path is the entry point', () => {
  assert.equal(isEntryPoint(relative(process.cwd(), migratePath), migrateUrl), true);
});

test('a symlink to migrate.mjs is the entry point', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'migrate-entry-')), 'migrate.mjs');
  symlinkSync(migratePath, link);
  assert.equal(isEntryPoint(link, migrateUrl), true);
});

test('another script, a missing path or no argv is not', () => {
  assert.equal(isEntryPoint(fileURLToPath(import.meta.url), migrateUrl), false);
  assert.equal(isEntryPoint(join(tmpdir(), 'no-such-migrate.mjs'), migrateUrl), false);
  assert.equal(isEntryPoint(undefined, migrateUrl), false);
});

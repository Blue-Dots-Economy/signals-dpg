/**
 * The account cut-over step of the migrate job (signals-dpg#1019, #1043,
 * #1044): fill contact, users and user_identities from the old "user" table,
 * keeping each id, and strip `usr_` from every account-id column. Runs between
 * the two migration phases, so the columns are still text and "user" still
 * exists.
 *
 * Every check runs before anything is written; any finding refuses the deploy
 * and leaves the database as it was. Output carries ids and counts only, never
 * names, phones or emails. Re-running picks up only users that still have no
 * keycloak identity and strips nothing twice.
 */

import { parsePiiKey } from './crypto.mjs';
import {
  assertSchema,
  countEarlierRunIds,
  counts,
  findBadValues,
  listPending,
  renameSystemUser,
  stripPrefix,
  takenHashes,
  userTableExists,
  writeRow,
} from './db.mjs';
import { assertNoEarlierRunIds, planBackfill } from './plan.mjs';

export class AccountCopyRefused extends Error {
  constructor(lines) {
    super(['account copy refused, nothing written:', ...lines.map((l) => `  ${l}`)].join('\n'));
    this.name = 'AccountCopyRefused';
  }
}

const SAMPLE = 5;

/** One line per reason: its count and at most SAMPLE old ids. */
function blockedLines(blocked) {
  const byReason = new Map();
  for (const b of blocked) byReason.set(b.reason, [...(byReason.get(b.reason) ?? []), b.id]);
  return [...byReason].map(([reason, ids]) => `blocked ${reason}: ${ids.length} (${ids.slice(0, SAMPLE).join(', ')})`);
}

const report = (c) =>
  `old users ${c.old_users}, migrated ${c.migrated} (participants ${c.participants}, services ${c.services}), contacts ${c.contacts}`;

/**
 * @param {import('pg').ClientBase} client
 * @param {{ piiKey?: string, log?: (m: string) => void }} opts
 * @returns {Promise<{ moved: number, stripped: { column: string, rows: number }[] }>}
 */
export async function copyAccounts(client, { piiKey, log = () => {} } = {}) {
  if (!(await userTableExists(client))) {
    log('no "user" table: nothing to copy');
    return { moved: 0, stripped: [] };
  }
  await assertSchema(client);
  assertNoEarlierRunIds(await countEarlierRunIds(client));
  log(`before: ${report(await counts(client))}`);

  // Old API pods may still write to "user"; the lock holds those writes back
  // from the read of pending users until the copy commits.
  let rows;
  let stripped;
  await client.query('BEGIN');
  try {
    await client.query('LOCK TABLE "user" IN SHARE ROW EXCLUSIVE MODE');
    await renameSystemUser(client);
    const pending = await listPending(client);
    let key = null;
    if (pending.length > 0) {
      try {
        key = parsePiiKey(piiKey);
      } catch (err) {
        throw new AccountCopyRefused([`${pending.length} users to copy, but ${err.message}`]);
      }
    }
    const plan = key ? planBackfill(pending, key, await takenHashes(client)) : { rows: [], blocked: [] };
    const bad = await findBadValues(client);

    if (plan.blocked.length > 0 || bad.length > 0) {
      throw new AccountCopyRefused([
        ...blockedLines(plan.blocked),
        ...bad.map(
          (b) =>
            `${b.column}: ${b.rows} (${b.ids.join(', ')})` +
            (b.upperCase > 0 ? `; ${b.upperCase} of them are uuids in upper case, store them lowercase` : ''),
        ),
      ]);
    }

    rows = plan.rows;
    for (const r of rows) await writeRow(client, r);
    stripped = await stripPrefix(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }

  log(`moved ${rows.length} users`);
  for (const s of stripped) if (s.rows > 0) log(`usr_ stripped: ${s.column}: ${s.rows}`);
  const after = await counts(client);
  log(`after: ${report(after)}`);
  if (after.old_users !== after.migrated) {
    throw new Error(`account copy: ${after.old_users - after.migrated} users still have no account; re-run the deploy`);
  }
  return { moved: rows.length, stripped };
}

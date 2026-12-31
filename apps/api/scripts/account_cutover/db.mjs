/**
 * All SQL for the account copy. Non-personal columns are copied inside Postgres
 * (`INSERT ... SELECT ... FROM "user"`), so timestamps never pass through a
 * JS Date. The old columns are `timestamp without time zone` holding UTC
 * (Drizzle writes toISOString()), hence `AT TIME ZONE 'UTC'`.
 */

export const ACTOR = 'service:account-cutover-migrate';

/** Account-id columns that get a foreign key to `users(id)`. */
export const FK_COLUMNS = [
  ['items', 'created_by'],
  ['item_actions', 'performed_by_service_user_id'],
  ['member', 'user_id'],
  ['apikey', 'user_id'],
  ['consent_record', 'user_id'],
  ['minor_guardian', 'user_id'],
  ['pii_reveal_audit', 'viewer_user_id'],
  ['pii_reveal_audit', 'revealed_item_owner'],
  ['item_metrics', 'owner_user_id'],
];

/**
 * Every column that holds an account id and becomes `uuid`. The owner columns
 * get no foreign key: `/network/action/perform` stores another instance's owner.
 */
export const ACCOUNT_COLUMNS = [
  ...FK_COLUMNS,
  ['item_actions', 'source_item_owner'],
  ['item_actions', 'target_item_owner'],
  ['action_events', 'source_item_owner'],
  ['action_events', 'target_item_owner'],
];

/**
 * Columns whose leading `usr_` (service accounts) is stripped, so each value
 * equals a `users.id`. Signals reads `user_id ?? reference_id` as a key's
 * account and service keys hold the user id in `reference_id`; org references
 * are `org_…`, so they never match.
 */
export const STRIP_COLUMNS = [...ACCOUNT_COLUMNS, ['apikey', 'reference_id']];

/** The foreign keys to "user" that migrations 0030 and 0031 drop. */
export const DROPPED_USER_FKS = [
  'items_created_by_fk',
  'item_actions_performed_by_service_user_id_user_id_fk',
  'member_user_id_user_id_fk',
  'apikey_user_id_user_id_fk',
];

/**
 * The old owner of records copied from other Blue Dots exchanges (only a
 * database that ran the exchange release before this one has it) and the uuid
 * it becomes: SYSTEM_USER_ID in @dpg/database.
 */
const OLD_SYSTEM_ID = 'system';
export const SYSTEM_ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

/** Gives the old `system` user and the copies it owns its uuid. Run inside the copy's transaction, before the checks. */
export async function renameSystemUser(db) {
  await db.query('UPDATE "user" SET id = $1 WHERE id = $2', [SYSTEM_ACCOUNT_ID, OLD_SYSTEM_ID]);
  await db.query('UPDATE items SET created_by = $1 WHERE created_by = $2', [SYSTEM_ACCOUNT_ID, OLD_SYSTEM_ID]);
}

const UUID_SQL = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const SAMPLE = 5;

const UPGRADE = 'phase 1 migrations did not reach the #1081 schema (0031)';

export async function userTableExists(db) {
  const { rows } = await db.query(`SELECT to_regclass('"user"') IS NOT NULL AS present`);
  return rows[0].present;
}

/**
 * Fails, before anything is written, unless the new tables exist, phone is
 * optional (0028), every column to strip exists, and no foreign key from those
 * tables (or their partitions) still points at "user" (0030, 0031).
 */
export async function assertSchema(db) {
  const { rows } = await db.query(
    `SELECT table_name, column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND (table_name, column_name) IN (('contact','phone_hash'),('users','id'),('user_identities','subject'))`,
  );
  if (rows.length !== 3) {
    throw new Error(`contact, users or user_identities is missing: ${UPGRADE}`);
  }
  if (rows.find((r) => r.table_name === 'contact').is_nullable !== 'YES') {
    throw new Error(`contact.phone_hash is still required: ${UPGRADE}`);
  }

  const { rows: cols } = await db.query(
    `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [[...new Set(STRIP_COLUMNS.map(([t]) => t))]],
  );
  const have = new Set(cols.map((r) => r.c));
  const missing = STRIP_COLUMNS.map(([t, c]) => `${t}.${c}`).filter((c) => !have.has(c));
  if (missing.length > 0) {
    throw new Error(`columns to strip are missing (${missing.join(', ')}): ${UPGRADE}`);
  }

  const { rows: fks } = await db.query(
    `SELECT DISTINCT c.conname FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.confrelid = to_regclass('"user"')
        AND (c.conname = ANY($1::text[])
             OR COALESCE(pg_partition_root(c.conrelid), c.conrelid)::regclass::text = ANY($2::text[]))
      ORDER BY c.conname`,
    [DROPPED_USER_FKS, [...new Set(STRIP_COLUMNS.map(([t]) => t))]],
  );
  if (fks.length > 0) {
    throw new Error(
      `foreign keys to "user" still exist (${fks.map((r) => r.conname).join(', ')}): ${UPGRADE}`,
    );
  }
}

/** Keycloak identities whose account id is not the subject minus `usr_`. */
export async function countEarlierRunIds(db) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM user_identities
      WHERE provider = 'keycloak' AND user_id::text <> regexp_replace(subject, '^usr_', '')`,
  );
  return rows[0].n;
}

/** Old users that have no keycloak identity yet, so a re-run picks up only new ones. */
export async function listPending(db) {
  if (!(await userTableExists(db))) return [];
  const { rows } = await db.query(
    `SELECT u.id, u.name, u.email, u.phone_number,
            (u.id = '${SYSTEM_ACCOUNT_ID}'
             OR EXISTS (SELECT 1 FROM member m
                         WHERE m.user_id IN (u.id, regexp_replace(u.id, '^usr_', '')) AND m.role = 'service')) AS is_service
       FROM "user" u
      WHERE NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.provider = 'keycloak' AND i.subject = u.id)
      ORDER BY u.created_at, u.id`,
  );
  return rows;
}

/** Lookup hashes already stored, so the plan can name a clashing user instead of failing mid-run. */
export async function takenHashes(db) {
  const { rows } = await db.query(
    `SELECT phone_hash AS h FROM contact WHERE phone_hash IS NOT NULL
     UNION ALL SELECT email_hash FROM contact WHERE email_hash IS NOT NULL`,
  );
  return new Set(rows.map((r) => r.h));
}

export async function writeRow(db, r) {
  if (r.contact) {
    const c = r.contact;
    await db.query(
      `INSERT INTO contact (id, phone_enc, phone_hash, email_enc, email_hash, phone_verified_at, email_verified_at,
                            created_at, created_by, updated_at, updated_by)
       SELECT $1, $2::text, $3::text, $4::text, $5::text,
              CASE WHEN $3::text IS NOT NULL AND u.phone_number_verified THEN u.updated_at AT TIME ZONE 'UTC' END,
              CASE WHEN $5::text IS NOT NULL AND u.email_verified THEN u.updated_at AT TIME ZONE 'UTC' END,
              u.created_at AT TIME ZONE 'UTC', $7, u.updated_at AT TIME ZONE 'UTC', $7
         FROM "user" u WHERE u.id = $6`,
      [c.id, c.phoneEnc, c.phoneHash, c.emailEnc, c.emailHash, r.subject, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO users (id, account_type, name_enc, contact_id, age, domains, role, banned, ban_reason, ban_expires,
                        tags, onboarded_by_org_id, onboarded_by_default, onboarded_via, onboarded_source_id,
                        onboarded_at, created_at, created_by, updated_at, updated_by)
     SELECT $1, $2::account_type, $3::text, $4::uuid, u.age, u.domains, u.role, COALESCE(u.banned, false),
            u.ban_reason, u.ban_expires AT TIME ZONE 'UTC', COALESCE(u.tags, '{}'::jsonb), u.onboarded_by_org_id,
            u.onboarded_by_default, u.onboarded_via, u.onboarded_source_id, u.onboarded_at AT TIME ZONE 'UTC',
            u.created_at AT TIME ZONE 'UTC', $6, u.updated_at AT TIME ZONE 'UTC', $6
       FROM "user" u WHERE u.id = $5`,
    [r.userId, r.accountType, r.nameEnc, r.contact?.id ?? null, r.subject, ACTOR],
  );
  await db.query(
    `INSERT INTO user_identities (provider, subject, user_id, created_by) VALUES ('keycloak', $1, $2, $3)`,
    [r.subject, r.userId, ACTOR],
  );
}

/** Numbers for the migrate log; null once "user" is gone. */
export async function counts(db) {
  if (!(await userTableExists(db))) return null;
  const { rows } = await db.query(
    `SELECT (SELECT count(*) FROM "user")::int AS old_users,
            (SELECT count(*) FROM user_identities i JOIN "user" u ON u.id = i.subject
              WHERE i.provider = 'keycloak')::int AS migrated,
            (SELECT count(*) FROM users WHERE account_type = 'participant')::int AS participants,
            (SELECT count(*) FROM users WHERE account_type = 'service')::int AS services,
            (SELECT count(*) FROM contact)::int AS contacts`,
  );
  return rows[0];
}

/**
 * Values that would break the uuid cast or a foreign key, judged as they will
 * be after the `usr_` strip. A value matches an account when an old user
 * becomes it or `users` already holds it. Returns only columns with bad rows,
 * each with at most SAMPLE offending values.
 */
export async function findBadValues(db) {
  const fk = new Set(FK_COLUMNS.map(([t, c]) => `${t}.${c}`));
  const out = [];
  for (const [t, c] of ACCOUNT_COLUMNS) {
    const stripped = `regexp_replace("${c}", '^usr_', '')`;
    const notUuid = `${stripped} !~ '${UUID_SQL}'`;
    const orphan = `NOT EXISTS (SELECT 1 FROM "user" u WHERE regexp_replace(u.id, '^usr_', '') = ${stripped})
                    AND NOT EXISTS (SELECT 1 FROM users a WHERE a.id::text = ${stripped})`;
    const bad = fk.has(`${t}.${c}`) ? `(${notUuid} OR (${orphan}))` : notUuid;
    const { rows } = await db.query(
      `SELECT count(*)::int AS n, (array_agg(DISTINCT "${c}"))[1:${SAMPLE}] AS ids,
              count(*) FILTER (WHERE ${stripped} ~* '${UUID_SQL}' AND ${notUuid})::int AS upper
         FROM "${t}" WHERE "${c}" IS NOT NULL AND ${bad}`,
    );
    if (rows[0].n > 0) out.push({ column: `${t}.${c}`, rows: rows[0].n, ids: rows[0].ids, upperCase: rows[0].upper });
  }
  return out;
}

/** Strips a leading `usr_` in every user-id column. Run inside the insert transaction. */
export async function stripPrefix(db) {
  const out = [];
  for (const [t, c] of STRIP_COLUMNS) {
    const { rowCount } = await db.query(
      `UPDATE "${t}" SET "${c}" = regexp_replace("${c}", '^usr_', '') WHERE "${c}" LIKE 'usr\\_%'`,
    );
    out.push({ column: `${t}.${c}`, rows: rowCount });
  }
  return out;
}

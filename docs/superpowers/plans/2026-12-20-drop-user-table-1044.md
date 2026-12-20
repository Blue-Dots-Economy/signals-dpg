# #1044: account ids as uuid, foreign keys to `users`, drop `user` — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One deploy moves every instance from the old `user` table to `users`: the release's migrate job copies the accounts, then turns the account-id columns into `uuid` with foreign keys to `users` and drops `user`.

**Architecture:** `migrate.mjs` applies migrations in two phases around a hold point (the first #1044 migration). Between them it runs the account copy (ported from adhoc-scripts `contact-account-backfill`), which needs Node for AES-256-GCM and `SIGNALS_PII_KEY`. Every check runs before the copy writes anything, so a refusal leaves the database at the #1081 schema. Phase 2 is one Drizzle transaction: type changes, foreign keys, indexes, `DROP TABLE "user"`.

**Tech Stack:** Node ESM scripts (`pg`, `drizzle-orm/migrator`), Drizzle ORM, Postgres 17, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-20-contact-account-identity-design.md` (signals-dpg #1019 / #1043 / #1044). This plan changes the spec's "#1044 after every instance passes in the test cluster" to "same release" (user decision 2026-12-20); Task 4 updates the spec.

## Global Constraints

- Same release tag as #1081. Cut-over window = stop callers, API to 0 replicas, snapshot, deploy, start. No adhoc step.
- The account copy runs only inside `migrate.mjs` (user-approved exception to "no data tools in release branches"). No route, no CLI command, nothing in `dist/`.
- **13 account-id columns become `uuid`:** `items.created_by`, `item_actions.performed_by_service_user_id`, `item_actions.source_item_owner`, `item_actions.target_item_owner`, `action_events.source_item_owner`, `action_events.target_item_owner`, `member.user_id`, `apikey.user_id`, `consent_record.user_id`, `minor_guardian.user_id`, `pii_reveal_audit.viewer_user_id`, `pii_reveal_audit.revealed_item_owner`, `item_metrics.owner_user_id`.
- **Foreign keys to `users(id)` on 9 of them.** `member.user_id` and `apikey.user_id`: `ON DELETE CASCADE`. The other 7 (`items.created_by`, `item_actions.performed_by_service_user_id`, `consent_record.user_id`, `minor_guardian.user_id`, `pii_reveal_audit.viewer_user_id`, `pii_reveal_audit.revealed_item_owner`, `item_metrics.owner_user_id`): `ON DELETE NO ACTION` (blocks the delete). Added fully validated (no `NOT VALID`).
- **No foreign key** on the 4 `*_item_owner` columns: they can name another instance's account (`/network/action/perform`).
- **Stay `text`:** `apikey.reference_id` (org or account id), `item_verification.verified_by` (org id), `aggregator_default_audit.changed_by` (Postgres role). Strip `usr_` only on the 13 account columns plus `apikey.reference_id` (as the adhoc tool did).
- New indexes: `member(user_id)`, `apikey(user_id)` if none exists.
- **Bad rows refuse the deploy:** before writing, count per column the values that (after stripping `usr_`) are not a uuid, and for the 9 FK columns the values that match no account. Any count > 0 → exit 1, print `<table>.<column>: <n>` and at most 5 offending ids per column, write nothing.
- Blocked users (adhoc `planBackfill` reasons) also refuse, same output rules. Output carries ids and counts only — never names, phones, emails.
- `SIGNALS_PII_KEY` is required only when there are users to copy; missing then → refuse with a clear message.
- Commits: one-line Conventional Commits, **no AI attribution**. Never hand-edit a generated migration; type changes need `USING col::uuid`, which drizzle-kit 0.31 does not emit for text→uuid, so they go in a `--custom` migration.

## Review Focus

1. Re-running the deploy after any failure (refusal, phase-2 error, pod killed mid-copy) must converge: copy is idempotent, strip never doubles, phase 2 retries.
2. Fresh install: no users, no key → plain migrate, `user` created then dropped in the same run.
3. A request carrying a non-uuid account id (path, query, body, `/network` body) must get 400/404, never a 500 from Postgres `22P02`.
4. Deleting an account that owns items/consent/audit rows must fail (FK), while member/apikey rows go with it.
5. `apikey.reference_id` holding an org id must survive untouched (no cast, no FK).

---

### Task 1: Account copy inside `migrate.mjs`

**Files:**
- Create: `apps/api/scripts/account_cutover/crypto.mjs`, `plan.mjs`, `db.mjs`, `run.mjs` (ported from adhoc-scripts `contact-account-backfill/lib/*` and `backfill.mjs`, main branch 944ba14)
- Create: `apps/api/scripts/__tests__/account_cutover_crypto.test.mjs`, `account_cutover_plan.test.mjs` (port adhoc `test/*.test.mjs`)
- Modify: `apps/api/scripts/migrate.mjs`
- Test: `apps/api/src/__tests__/account_cutover_migrate.integration.test.ts`

**Interfaces:**
- Produces: `export const HOLD_BEFORE_TAG` in `migrate.mjs` = the tag of Task 2's first migration (set to the real tag in Task 2; use a placeholder constant until then and make phase 1 apply everything when the tag is absent from the journal).
- Produces: `export async function runMigrations({ url, piiKey, log })` in `migrate.mjs` (main() calls it; tests call it).
- Produces: `export async function copyAccounts(client, { piiKey, log }) → { moved, stripped }`, throws `AccountCopyRefused` (message lists counts/ids) in `account_cutover/run.mjs`.

- [ ] **Step 1: Port the unit tests** from adhoc `test/crypto.test.mjs` and `test/plan.test.mjs`; they pin the same ciphertext/hash values Signals pins. Run: `pnpm --filter api exec vitest run scripts/__tests__/account_cutover_*.test.mjs` → FAIL (modules missing).
- [ ] **Step 2: Port `crypto.mjs` and `plan.mjs` unchanged**; port `db.mjs` with: `STRIP_COLUMNS` = the 13 account columns + `apikey.reference_id`; drop `assertSchema`'s "foreign keys still exist" message referring to adhoc; `listPending`/`counts` return nothing when `to_regclass('"user"')` is null. Re-run Step 1 → PASS.
- [ ] **Step 3: Write the integration test** (creates a throwaway database `acct_cutover_<random>` with `CREATE DATABASE`, drops it after). Cases:
  - `fresh install: no key, no users → migrations complete, "user" gone, 13 columns are uuid, 9 FKs exist`
  - `old instance: users + service account (usr_ id) + items/actions/consent/metrics rows → after run every account has users/user_identities rows, ids equal old ids minus usr_, columns uuid, "user" gone`
  - `blocked user (duplicate phone) → throws AccountCopyRefused naming the id, database still has "user" and text columns (nothing copied)`
  - `orphan consent_record.user_id → refused with "consent_record.user_id: 1"`
  - `non-uuid item_actions.source_item_owner → refused`
  - `re-run after success → no-op, exit clean`
  - `users to copy but no key → refused, message names SIGNALS_PII_KEY`
  To seed the old state: `runMigrations` with a test-only `stopBefore` option (phase 1 only), insert rows, then `runMigrations` again. Run: `pnpm --filter api exec vitest run --config vitest.integration.config.ts src/__tests__/account_cutover_migrate.integration.test.ts` → FAIL.
- [ ] **Step 4: Implement.** `migrate.mjs`: keep steps 1–2; step 3 becomes phase 1 = `readMigrationFiles({ migrationsFolder })` sliced before `HOLD_BEFORE_TAG`, applied with `db.dialect.migrate(slice, db.session, config)` (what `drizzle-orm/node-postgres/migrator` does internally); then `copyAccounts` (checks → one transaction: inserts + strip); then phase 2 = full `migrate()`. `copyAccounts` order: return early if `"user"` is absent; `assertNoEarlierRunIds`; `planBackfill`; bad-row counts per Global Constraints (stripped value `!~ uuid regex`; FK columns: stripped value not in `regexp_replace(u.id,'^usr_','')` of `"user"` and not in `users.id::text`); refuse if any; else write. Run Step 3 → PASS; run Step 1 → PASS.
- [ ] **Step 5: Commit** `feat(api): copy accounts inside the migrate step`.

### Task 2: Migrations — uuid columns, foreign keys, drop `user`

**Files:**
- Create: custom migration via `pnpm --filter api exec drizzle-kit generate --custom --name account_ids_uuid` (13 `ALTER COLUMN … SET DATA TYPE uuid USING col::uuid`, FKs + `ON DELETE` rules on `items`/`item_actions` (custom tables), comment lines per the drizzle README)
- Create: generated migration from Drizzle schema changes (`pnpm db:generate:api`): FKs on `member`, `apikey`, `consent_record`, `minor_guardian`, `pii_reveal_audit`, `item_metrics`; indexes; `DROP TABLE "user"`
- Modify: `apps/api/db/postgres/schema/auth.ts` (remove `user`; `member.userId`, `apikey.userId` → `uuid(...).references(() => users.id, { onDelete: 'cascade' })`), `consent_record.ts`, `minor_guardian.ts`, `pii_reveal_audit.ts`, `metrics.ts`, the Drizzle definitions of `items` / `item_actions` / `action_events` columns
- Modify: `apps/api/db/table-classes.json`, `apps/api/db/postgres/schema.sql` (`pnpm schema:bundle`), `scripts/migrate.mjs` `HOLD_BEFORE_TAG` = the custom migration's tag
- Modify: `apps/api/src/__tests__/account_cutover_fks.integration.test.ts` (now asserts the new state)

- [ ] **Step 1: Update `account_cutover_fks.integration.test.ts`** to assert: no relation `"user"`; the 13 columns are `uuid`; the 9 FKs reference `users` with the delete rules above; no FK on the 4 owner columns; deleting an account with a `member` + `apikey` row removes them; deleting an account that has an item fails with `23503`. Run → FAIL.
- [ ] **Step 2: Write the custom migration, then the schema changes, then generate.** The generated migration will repeat `SET DATA TYPE uuid` without `USING`; on columns the custom migration already converted these are no-ops — keep them (never hand-edit generated SQL). Order in the journal: custom first, generated second. Set `HOLD_BEFORE_TAG`.
- [ ] **Step 3: Run** `pnpm schema:bundle`, `pnpm --filter api db:check:parity`, `pnpm --filter api db:check:standard`, the Step 1 test, and Task 1's integration test → all PASS.
- [ ] **Step 4: Commit** `feat(api): store account ids as uuid with foreign keys to users`.

### Task 3: Code that reads or writes account ids

**Files:**
- Modify: `apps/api/src/services/metrics/recompute.ts` (lines ~129, ~250: drop `::text`), `apps/api/src/services/verification/attach.ts` (~105: drop `::text`), any other `::text` cast added by #1081 on these columns (`git grep -n "::text" apps/api/src`)
- Modify: Zod schemas taking an account id from a caller → `z.string().uuid()`: `packages/schemas/src/admin/participant.ts` (`user_id`), `admin/participant_decrypt.ts`, `api/action_schemas.ts` (`source_item_owner`, `target_item_owner`), `api/item_schemas.ts` (`created_by` filter), and any route param/query found by `git grep -nE "user_id|owner|created_by" apps/api/src/routes`
- Delete: `apps/api/scripts/migrate_users_to_keycloak.ts`, `apps/api/src/services/auth/migrate_core.ts` and their tests; the `keycloak:migrate:users` script in `apps/api/package.json`
- Test: one route test per changed schema (`… returns 400 for a non-uuid user_id`)

- [ ] **Step 1: Write the 400 tests** for each changed input. Run → FAIL (today: 500 or 404).
- [ ] **Step 2: Change the schemas and drop the casts.** Regenerate `openapi.json` with `pnpm --filter api spec:dump` if the repo's API standard check needs it.
- [ ] **Step 3: Delete the old-table scripts.** `pnpm typecheck` → clean.
- [ ] **Step 4: Run** `pnpm --filter api test` and the integration suites touched by #1081 (`account_store`, `user_writer`, `account_columns`, `participant*`, `dashboard`, `verification*`, `recompute*`) → PASS (known local failures listed in the ledger stay as they were).
- [ ] **Step 5: Commit** `refactor(api): drop text casts and validate account ids as uuid`.

### Task 4: Docs and runbook

**Files:**
- Modify: the spec (#1044 section: same release, 13 columns, delete rules, single-flow runbook, rollback = snapshot + previous release), `docs/operations/migrations.md` (the hold point and the copy), `.claude/rules/table-design.md` (table list: no `user`), `.claude/rules/database-conventions.md` (`users.tags` wording if it says `user`), `apps/api/drizzle/README.md` (hold point)
- [ ] **Step 1: Edit.** Runbook steps: announce downtime → stop callers (ingress, aggregator, voice bot, search relevance, CronJobs `campaign-manager-platform-sync`, `s3-export-<slug>`) → API to 0 → snapshot → deploy (migrate job: copy + #1044) → if it refuses: fix the named rows, deploy again → start. Rollback: restore snapshot, deploy previous release.
- [ ] **Step 2: Commit** `docs(api): single-flow account cut-over runbook`.

## Outside this plan (separate PRs, same release)

- **bluedots-automation:** add `SIGNALS_PII_KEY` to the migrate Job's `$needed` keys (`migrate-env.yaml`); `provision_service_users.sql` compares `user_id::text = _user_id` so it works on text and uuid; drop the `"user"` grant in `common-services` `postgres-bootstrap-job.yaml`; runbook note in `helm/CLAUDE.md`.
- **adhoc-scripts:** `platform-sync/lib/policy.py` and `signals-s3-export` compare `created_by::text` / `*_owner::text`; `contact-account-backfill/README.md` says the release now does the copy (tool superseded).
- **bluedots-e2e:** check fixtures for `uuid = text` comparisons against the 13 columns.

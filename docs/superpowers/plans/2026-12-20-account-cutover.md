# Account cut-over (#1043 + #1080) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop every read and write of the old `user` table in one release: accounts, contact details and sign-in identities come from `users`, `contact` and `user_identities`.

**Architecture:** One module, `src/services/accounts/account_store.ts`, owns every query on the three tables (find by identity, phone or email; read and decrypt contact details; create; update). Every caller of the old table moves onto it. Ids keep their values; the two item foreign keys to `user` are dropped (they return, pointing at `users`, with #1044).

**Tech Stack:** Fastify, Drizzle (Postgres 17), Vitest, `@dpg/auth` (PII crypto, lookup hashes), `@dpg/schemas` (`normalizeE164Phone`).

**Spec:** `docs/superpowers/specs/2026-12-20-contact-account-identity-design.md`, section "#1043 + #1080: one hard cut-over".

## Global Constraints

- Hard cut-over: after this release no request path reads or writes `user`. No dual writes, no fallback to the old table.
- Ids keep their values. A service id `usr_<uuid>` becomes `<uuid>`. New accounts get `uuidv7()` from `apps/api/db/postgres/uuidv7.ts`.
- Phone lookups hash the E.164 form from `normalizeE164Phone`; email lookups use `emailLookupHash` (trims, lowercases). An input that does not normalise is "not found", never an error to the caller.
- Name, phone and email are stored encrypted (`encryptPiiBlob(value, getPiiKey())`) and read through `decryptPiiBlob`. Reveal rules do not change: no new response field may carry them.
- `created_by` / `updated_by` on the new tables: `account:<uuid>` for a person acting, `service:<client_id>` for a service, `system:signals-api` when the server acts on its own (first sign-in, token sync).
- No user-id column changes type in this release; all stay `text`. The two item foreign keys to `user` are dropped, not re-pointed (Postgres 17 cannot add `NOT VALID` foreign keys on partitioned tables).
- Does not depend on #1051: `member` and `apikey` stay; their foreign keys to `user` are dropped (Task 1b) and their `user_id` values lose `usr_` in the backfill. `auth_middleware.ts` and `service_account.ts` read the account through the store (Task 4).
- Repo rules: no `any`, no `as` casts (Zod), `===`, routes never throw, comments say what the code cannot, no `// TODO`, tests in `__tests__/` beside the code, short Conventional Commits, no AI attribution in commits or PR bodies. Never hand-edit a generated migration; custom ones via `drizzle-kit generate --custom`.

## Review Focus

1. **A Keycloak phone attribute without `+`** (for example `9876543210`) at first sign-in: sign-in still succeeds through the identity; the clash check simply finds nothing. Test in Task 4.
2. **Admin onboarding with an email differing only in case** from an existing person: finds that person, does not create a second account. Test in Task 5.
3. **Two first sign-ins for the same `sub` at once:** one account; the loser returns the winner's (`created: false`). Test in Task 3.
4. **A person with no stored name:** notifications and `/auth/me` get `null`/empty, not a decrypt error. Test in Task 2.
5. **A service account (no contact):** `readContact` returns all-null contact fields; `request.user.email` is `''` as today. Test in Task 2.

---

### Task 1: Drop the item foreign keys to `user`

**Files:**
- Create: `apps/api/drizzle/0030_account_cutover_fks.sql` (custom), its snapshot and journal entry
- Modify: `packages/database/src/utils/sql_scripts/core/create_items.sql`, `packages/database/src/utils/sql_scripts/core/create_actions_events.sql` (stop declaring and re-adding the foreign keys to `"user"`), `apps/api/db/postgres/schema.sql` (via `pnpm schema:bundle`)
- Test: `apps/api/src/__tests__/account_cutover_fks.integration.test.ts`

**Interfaces:**
- Produces: no foreign key from `items.created_by` or `item_actions.performed_by_service_user_id` to `"user"`; both columns stay `text`. #1044 adds the `uuid` type and the foreign keys to `users`.

- [ ] **Step 1: Write the failing test.** On a migrated DB: `it('accepts an item whose creator exists only in users')` creates a `users` row (service account, no contact) and an item (and an action with that id as `performed_by_service_user_id`) → ok; `it('has no foreign key from items or item_actions to user')` asserts `pg_constraint` has no row with `confrelid = '"user"'::regclass` and `conrelid` in (`items`, `item_actions`) or any of their partitions.
- [ ] **Step 2: Run it, expect FAIL** (the old keys refuse a creator missing from `user`).
- [ ] **Step 3: Write the migration** dropping `items_created_by_fk` and `item_actions_performed_by_service_user_id_user_id_fk` (`IF EXISTS`), with a header like `0027`. Change the two SQL scripts so a fresh `schema.sql` and new partitions never re-create them. `pnpm schema:bundle`.
- [ ] **Step 4: Run the test, expect PASS**; `pnpm --filter api test`, `pnpm schema:bundle:check`, `db:check:standard`.
- [ ] **Step 5: Commit** `feat(api): drop the item foreign keys to the old user table`

### Task 1b: Drop the `member` and `apikey` foreign keys to `user`

**Files:**
- Create: `apps/api/drizzle/0031_*` (generated: remove `.references(() => user.id, …)` from `member.userId` and `apikey.userId` in `db/postgres/schema/auth.ts`), regenerate `schema.sql`
- Test: extend `apps/api/src/__tests__/account_cutover_fks.integration.test.ts`

- [ ] **Step 1: Failing test** `accepts member and apikey rows for an account that exists only in users`; extend the `pg_constraint` test to `member` and `apikey`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3:** remove the two `.references(...)` in the schema, `drizzle-kit generate --name drop_member_apikey_user_fks`, `pnpm schema:bundle`; keep or add the index on each `user_id` (table standard).
- [ ] **Step 4: Run, expect PASS**; unit suite, `schema:bundle:check`, `db:check:standard`.
- [ ] **Step 5: Commit** `feat(api): drop the member and apikey foreign keys to the old user table`

### Task 2: Account store

**Files:**
- Create: `apps/api/src/services/accounts/account_store.ts`
- Test: `apps/api/src/services/accounts/__tests__/account_store.integration.test.ts`

**Interfaces:**
- Consumes: `contact`, `users`, `user_identities` (`db/postgres/schema/contact_account.ts`); `encryptPiiBlob`, `decryptPiiBlob`, `getPiiKey`, `phoneLookupHash`, `emailLookupHash` (`@dpg/auth`); `normalizeE164Phone` (`@dpg/schemas`); `uuidv7`.
- Produces (all take an optional `exec: DbOrTx = db` last):
  - `type AccountRow = typeof users.$inferSelect`
  - `interface ContactDetails { name: string | null; email: string | null; phone: string | null; emailVerified: boolean; phoneVerified: boolean }`
  - `findAccountBySubject(subject: string): Promise<AccountRow | null>` (provider `keycloak`)
  - `findAccountByPhone(raw: string): Promise<AccountRow | null>` (normalises; participant accounts only)
  - `findAccountByEmail(raw: string): Promise<AccountRow | null>`
  - `readContact(accountId: string): Promise<ContactDetails | null>` (null when no account; all-null fields for a service account)
  - `interface NewAccount { id: string; accountType: 'participant' | 'service'; subject: string; name: string | null; email: string | null; emailVerified: boolean; phone: string | null; phoneVerified: boolean; actor: string; account?: Partial<Omit<typeof users.$inferInsert, 'id' | 'accountType' | 'contactId' | 'nameEnc'>> }`
  - `createAccount(input: NewAccount): Promise<{ ok: true; id: string } | { ok: false; code: 'IDENTITY_CONFLICT' | 'CONTACT_REQUIRED'; message: string }>` — one transaction (uses `exec` if it is already one); `23505` on a contact hash or the identity key → `IDENTITY_CONFLICT`; participant with neither phone nor email → `CONTACT_REQUIRED` before any write.
  - `updateContact(accountId: string, patch: Partial<Pick<ContactDetails, 'name' | 'email' | 'phone' | 'emailVerified' | 'phoneVerified'>>, actor: string): Promise<{ ok: true } | { ok: false; code: 'IDENTITY_CONFLICT'; message: string }>` — sets `*_verified_at = now()` when a flag turns true and clears it when the value changes; bumps `version`.
  - `updateAccount(accountId: string, patch: NewAccount['account'], actor: string): Promise<void>` — bumps `version`, sets `updated_at/by`.

- [ ] **Step 1: Write the failing tests.** `creates a participant with contact and identity and finds it by subject, phone and email` (phone given as `+919876543210`, found via `findAccountByPhone('+91 98765 43210')`; email found via `'  A@B.org'`); `reads decrypted contact details`; `returns all-null contact details for a service account`; `returns null name when none is stored`; `refuses a second account on the same phone with IDENTITY_CONFLICT and writes nothing`; `refuses a participant with no phone or email with CONTACT_REQUIRED`; `updateContact changes the email, re-hashes it and clears email_verified_at`; `findAccountByPhone returns null for 'not a phone'`.
- [ ] **Step 2: Run, expect FAIL** (module missing).
- [ ] **Step 3: Implement** the functions above. `findAccountByPhone` returns `null` without a query when `normalizeE164Phone` returns null.
- [ ] **Step 4: Run, expect PASS**; `pnpm exec tsc --noEmit` clean.
- [ ] **Step 5: Commit** `feat(api): account store for contact, users and identities`

### Task 3: User writer creates accounts

**Files:**
- Modify: `apps/api/src/services/auth/user_writer.ts`
- Test: `apps/api/src/services/auth/__tests__/user_writer.test.ts` (and its integration test if present)

**Interfaces:**
- Consumes: `createAccount`, `findAccountBySubject` (Task 2).
- Produces: `insertLocalUser(input: LocalUserInsert, log, exec?)` keeps its name and result union; `LocalUserInsert.extra` becomes `NewAccount['account']`; adds `accountType` (default `'participant'`) and `actor: string`. `existing` in the `created: false` branch becomes `AccountRow`.

- [ ] **Step 1: Write the failing tests.** `creates the account, contact and identity with the given id`; `returns created:false with the existing account when the identity already exists` (simulates the concurrent first sign-in: two calls with the same id, second gets `created: false`); `maps a phone or email held by another account to IDENTITY_CONFLICT`; `still refuses a non-UUID id`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** by delegating to `createAccount`; on `IDENTITY_CONFLICT`, re-read with `findAccountBySubject(input.id)` to tell "same person, concurrent" (`created: false`) from "someone else" (`IDENTITY_CONFLICT`).
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(api): user writer creates accounts in the new tables`

### Task 4: Sign-in and self sign-up

**Files:**
- Modify: `src/services/auth/provisioning.ts`, `src/services/auth/self_signup.ts`, `src/services/auth/service_account.ts` (client → org → `member` → account, read through the store), `plugins/auth/auth_middleware.ts` (API-key owner → account through the store), `plugins/auth/resolve_session.ts` (only if it reads `user`), `src/routes/v1/auth/me.ts` (only if needed)
- Test: `src/services/auth/__tests__/provisioning.test.ts`, `self_signup` tests

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces: `ProvisionedUser` unchanged in shape (`id, email, name, role`), filled from `AccountRow` + `readContact`.

- [ ] **Step 1: Update/write the failing tests.** `first sign-in creates an account whose id is the token sub`; `a returning sub is found through user_identities`; `token sync updates the contact email and verified flag`; `a phone claim without '+' does not block sign-in` (Review Focus 1); `gated self-signup refuses a sub with no identity`; `identifierAlreadyKnown finds an existing phone in any format`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Replace** the `user` reads/updates with `findAccountBySubject`, `updateContact` (actor `system:signals-api`), the clash check with `findAccountByPhone`/`findAccountByEmail` (excluding the caller's own id), `applySignupExtras` with `updateAccount`. Delete `normalizePhone`/`normalizeEmail` if no longer used.
- [ ] **Step 4: Run** the auth tests, then `pnpm --filter api test`; expect PASS.
- [ ] **Step 5: Commit** `feat(api): sign-in reads accounts from the new tables`

### Task 5: Admin participant routes

**Files:**
- Modify: `src/routes/v1/admin/participant.ts`, `participant_read.ts`, `participant_decrypt.ts`
- Test: their `__tests__/*.integration.test.ts` and `participant_group.test.ts`

**Interfaces:**
- Consumes: Tasks 2–3. Response shapes do not change (`openapi.json` must not change: `pnpm --filter api spec:dump` gives no diff).

- [ ] **Step 1: Update the tests' seeding to `createAccount`, and add** `onboarding an email that differs only in case finds the existing participant` (Review Focus 2); `participant read by phone without '+' finds the participant`; `decrypt returns the creator's name, email and phone from the new tables`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Replace** `findExistingUser` with `findAccountByEmail`/`findAccountByPhone`; the age updates with `updateAccount`; the orphan delete with a delete of the account (identity cascades; delete the contact when no other account uses it); the decrypt join with `users` plus `readContact` per creator.
- [ ] **Step 4: Run the three integration suites and `pnpm --filter api test`; expect PASS. `spec:dump` gives no diff.**
- [ ] **Step 5: Commit** `feat(api): admin participant routes use accounts`

### Task 6: Consent, U18, support and notifications

**Files:**
- Modify: `src/routes/v1/auth/u18_precheck.ts`, `src/routes/v1/consent/get_consent_status_by_identifier.ts`, `src/routes/v1/consent/u18_guardian.ts`, `src/routes/v1/support/submit_support.ts`, `src/notifications/resolve_owner.ts`, `src/services/minor_guardian_repo.ts` (`getWardAge`, `setWardAge`)
- Test: their existing tests, `src/routes/v1/consent/__tests__/u18_test_helpers.ts`

- [ ] **Step 1: Update the seeding helpers to `createAccount`, and add** `consent status by identifier finds a phone given without '+'` (today it matches the raw string); `resolveOwnerNameEmail returns null name for an account without one` (Review Focus 4).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Replace** each lookup with `findAccountByPhone`/`findAccountByEmail`, each contact read with `readContact`, and age with `users.age`.
- [ ] **Step 4: Run the touched suites, then `pnpm --filter api test`; expect PASS.**
- [ ] **Step 5: Commit** `feat(api): consent, U18, support and notifications read accounts`

### Task 7: Account columns everywhere else

**Files:**
- Modify: `src/routes/v1/user/user_domains.ts`, `src/routes/v1/action/_resolve_acting_actor.ts`, `src/services/item_service.ts`, `src/services/items/single_domain_lock.ts`, `src/services/verification/attach.ts`, `src/services/aggregator/default_aggregator.ts` (raw `UPDATE "user"`), `src/services/metrics/recompute.ts` (raw `JOIN "user"`), `src/services/auth/app_first_login.ts` (raw tags update)
- Test: their existing tests and integration suites

- [ ] **Step 1: Update the tests' seeding to `createAccount`; add** `default-aggregator tagging writes onboarded_by_org_id on users`; `claimAppFirstLogin sets the tag once on users`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Switch** each query from `user` to `users` (same column names, `timestamptz` now). Raw SQL: `"user"` → `users`; bump `version` and set `updated_at` in every update.
- [ ] **Step 4: Run `pnpm --filter api test` and `pnpm --filter api test:integration`; expect PASS.**
- [ ] **Step 5: Commit** `feat(api): account columns read and written on users`

### Task 8: Scripts and the done-when check

**Files:**
- Modify: `apps/api/scripts/create_admin_user.ts`, `apps/api/scripts/seed_purple_dot.ts`, `apps/api/scripts/seed_service_users.ts`, any remaining test helper that inserts `user`
- Unchanged: `scripts/migrate_users_to_keycloak.ts`, `src/services/auth/migrate_core.ts` (deleted with `user` in #1044)

- [ ] **Step 1: Switch** the scripts to `insertLocalUser` / the account store; `seed_service_users` creates `service` accounts with plain uuid v7 ids (no `usr_`).
- [ ] **Step 2: Done-when check.** Run: `grep -rnE --include='*.ts' "userTable|from\(user\)|update\(user\)|insert\(user\)|\"user\"" apps/api/src apps/api/plugins apps/api/scripts packages | grep -v -E "__tests__|migrate_core|migrate_users_to_keycloak"` → expect no output.
- [ ] **Step 3: Full verification.** `pnpm typecheck`, `pnpm --filter api test`, `pnpm --filter api test:integration`, `db:check:standard`, `schema:bundle:check`, `spec:dump` no diff. Expect all green.
- [ ] **Step 4: Commit** `chore(api): scripts create accounts through the writer`

### Task 9 (adhoc-scripts repo): backfill for the cut-over

**Files** (`adhoc-scripts/contact-account-backfill/`, new branch off `main`):
- Modify: `lib/plan.mjs`, `lib/db.mjs`, `backfill.mjs`, `README.md`, `test/plan.test.mjs`

**Interfaces:**

- [ ] **Step 1: Write the failing tests.** `keeps a participant's id as the account id`; `strips usr_ from a service id`; `blocks an id that is not a UUID after stripping` (reason `id_not_uuid`).
- [ ] **Step 2: Run `npm test`, expect FAIL.**
- [ ] **Step 3: Implement.** `userId` = old id (prefix stripped); identity `subject` = old id unchanged. After the inserts, in the same transaction: `UPDATE ... SET col = regexp_replace(col, '^usr_', '') WHERE col LIKE 'usr\_%'` for the text user-id columns (`consent_record.user_id`, `minor_guardian.user_id`, `pii_reveal_audit.viewer_user_id`, `pii_reveal_audit.revealed_item_owner`, the metrics owner id, `item_verification.verified_by`, `aggregator_default_audit.changed_by`, `item_actions.source_item_owner`/`target_item_owner`, `action_events.source_item_owner`/`target_item_owner`, `items.created_by`, `item_actions.performed_by_service_user_id`, `member.user_id`, `apikey.user_id`). The schema check also requires the four foreign keys to `user` to be gone (migrations 0030, 0031). README: the four-step window from the spec.
- [ ] **Step 4: Run `npm test` and the real-Postgres run** (seed a participant, a `usr_` service account with an `item_actions` row, a non-UUID id): expect the non-UUID one blocked, the rest moved, and no `usr_` value left in any listed column.
- [ ] **Step 5: Commit** `feat(contact-account-backfill): keep ids and strip usr_ for the cut-over`

### Task 10 (bluedots-automation repo): service-user provisioning writes accounts

**Files:**
- Modify: `helm/signals/charts/api/files/provision_service_users.sql` (and its render/snapshot tests)

- [ ] **Step 1:** a new service user gets a `users` row (`account_type = 'service'`, plain uuid id, no `usr_`, `created_by = 'service:provision-service-users'`) and a `user_identities` row (`provider = 'keycloak'`, `subject` = the id); an existing one is found by its `member` row for the org (`role = 'service'`) instead of `user.email`. `member` and `apikey` writes are unchanged apart from the id.
- [ ] **Step 2:** run the chart's tests and render; run the SQL twice against a migrated database (idempotent), confirm no `user` row is written.
- [ ] **Step 3: Commit** `feat(signals): provision service users as accounts`; ships in the same release as the cut-over.


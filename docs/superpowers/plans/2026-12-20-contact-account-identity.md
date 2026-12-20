# Contact, account and sign-in identity tables (#1042) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the `contact`, `users` and `user_identities` tables and the keyed-hash helper, with nothing reading them yet.

**Architecture:** Declarative Drizzle tables in `apps/api/db/postgres/schema/`, a generated migration plus a hand-written comments migration (the `idempotency_key` pattern, 0024/0025). uuid v7 keys come from a `uuidv7()` SQL function, because Postgres 17 has none (18 has it built in under the same name). Lookup hashes live next to the PII crypto in `packages/auth`.

**Tech Stack:** Drizzle ORM + drizzle-kit, Postgres 17, vitest, Node `crypto` (`hkdfSync`, `createHmac`).

**Spec:** `docs/superpowers/specs/2026-12-20-contact-account-identity-design.md`

## Global Constraints

- Keys: uuid v7 (`users`, `contact`); `user_identities` keyed by (`provider`, `subject`).
- Entity metadata: `created_at`, `updated_at` (`timestamptz NOT NULL DEFAULT now()`), `created_by`, `updated_by` (`text NOT NULL`), `version integer NOT NULL DEFAULT 1`. Link: `created_at`.
- Every table and column has a `COMMENT`; every FK has an index; no nullable booleans; no `timestamp` without time zone (`pnpm --filter api db:check:standard`).
- Encryption: `encryptPiiBlob(value, getPiiKey())`. Lookup hash: HMAC-SHA256, key = `hkdfSync('sha256', getPiiKey(), '', 'contact-lookup:v1', 32)`, hex output.
- Phone is hashed in E.164 (`^\+[1-9][0-9]{9,14}$`); email lowercased and trimmed.
- Never hand-edit a generated migration; never run Prettier (the repo has no config).
- Commits: short Conventional Commits, no AI attribution.

## Review Focus

1. Email with different case or spaces must give the same hash → Task 1 test.
2. A phone not in E.164 (e.g. `9876543210`) must be refused, not hashed into a second contact → Task 1 test.
3. A participant account without a contact must be refused; a service account without one allowed → Task 3 test.
4. A second contact with the same phone or email must be refused → Task 3 test.
5. Missing `SIGNALS_PII_KEY` must throw, not hash with an empty key → Task 1 test.

---

### Task 1: Contact lookup hash

**Files:**
- Create: `packages/auth/src/contact_lookup.ts`
- Modify: `packages/auth/src/index.ts` (export it)
- Test: `packages/auth/src/__tests__/contact_lookup.test.ts`

**Interfaces:**
- Produces: `phoneLookupHash(e164: string): string`, `emailLookupHash(email: string): string` (64-char hex). Both throw `PiiCryptoError('KEY_MISSING', …)` without a key; `phoneLookupHash` throws `PiiCryptoError` with code `INVALID_INPUT` on a non-E.164 value.

- [ ] **Step 1: Write the failing tests** (set `SIGNALS_PII_KEY` to a fixed 32-byte base64 key and call `_resetPiiKeyCacheForTests()` in `beforeEach`)
  - same phone → same 64-hex hash; different phone → different hash;
  - `emailLookupHash(' A@B.org ')` equals `emailLookupHash('a@b.org')`;
  - `phoneLookupHash('9876543210')` throws `INVALID_INPUT`;
  - the hash differs from a plain `HMAC(piiKey, value)` (subkey is used);
  - with `SIGNALS_PII_KEY` unset, both throw `KEY_MISSING`.
- [ ] **Step 2: Run** `pnpm --filter auth exec vitest run src/__tests__/contact_lookup.test.ts` → FAIL (module not found).
- [ ] **Step 3: Implement** in `contact_lookup.ts`; add `INVALID_INPUT` to the `PiiCryptoErrorCode` union in `pii_crypto.ts`. Derive the subkey once per key buffer.
- [ ] **Step 4: Run** the test → PASS.
- [ ] **Step 5: Commit** `feat(auth): keyed lookup hash for contact phone and email`.

### Task 2: `uuidv7()` SQL function

**Files:**
- Create: `apps/api/drizzle/0026_uuidv7.sql` via `pnpm --filter api exec drizzle-kit generate --custom --name=uuidv7`
- Test: `apps/api/src/db/__tests__/uuidv7.integration.test.ts` (create the folder if absent)

**Interfaces:**
- Produces: SQL `uuidv7() RETURNS uuid`, used as the default for `contact.id` and `users.id`.

- [ ] **Step 1: Write the failing test:** `SELECT uuidv7()` twice; each matches `/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`, and the second sorts after the first (`>`), for two values taken 2 ms apart.
- [ ] **Step 2: Run** `pnpm --filter api exec vitest run --config vitest.integration.config.ts src/db/__tests__/uuidv7.integration.test.ts` → FAIL (function does not exist).
- [ ] **Step 3: Write the migration:** `CREATE OR REPLACE FUNCTION uuidv7() RETURNS uuid LANGUAGE sql VOLATILE` that puts the 48-bit Unix-ms timestamp in the first 6 bytes of `gen_random_uuid()` and sets the version nibble to 7 (`overlay(... placing ...)` + `set_bit` for bits 52–53 is the usual form). `COMMENT ON FUNCTION` saying Postgres 18 provides the same function built in.
- [ ] **Step 4: Run** `pnpm --filter api db:migrate:deploy` against the local DB, then the test → PASS.
- [ ] **Step 5: Commit** `feat(api): uuidv7() for uuid v7 keys`.

### Task 3: The three tables

**Files:**
- Create: `apps/api/db/postgres/schema/contact_account.ts`; modify `schema/index.ts`
- Create: generated `apps/api/drizzle/0027_*.sql` (`pnpm db:generate:api`) and custom `0028_contact_account_comments.sql`
- Modify: `apps/api/db/table-classes.json` (`contact` entity, `users` entity, `user_identities` link; `user` note → "Replaced by contact, users, user_identities (#1019)")
- Modify: `.claude/rules/table-design.md` existing-tables list (add the three rows)
- Test: `apps/api/src/db/__tests__/contact_account.integration.test.ts`

**Interfaces:**
- Consumes: `uuidv7()` (Task 2), `phoneLookupHash`/`emailLookupHash` (Task 1) in the test only.
- Produces: Drizzle tables `contact`, `users`, `user_identities` exported from `@api/db/postgres/schema`; `account_type` pgEnum `('participant','service')`.

Columns are exactly the spec's tables. Constraint names:
- `contact_phone_hash_unique`; `contact_email_hash_unique` (partial, `WHERE email_hash IS NOT NULL`);
- `users_contact_required_chk`: `account_type = 'service' OR contact_id IS NOT NULL`;
- `users_contact_type_unique` on (`contact_id`, `account_type`) — also indexes the FK;
- `users.contact_id` FK ON DELETE RESTRICT; `users.onboarded_by_org_id` FK `organization.id` with `users_onboarded_by_org_idx`;
- `users.banned` and `onboarded_by_default`: `boolean NOT NULL DEFAULT false`;
- `user_identities_pkey` (`provider`, `subject`); FK `user_id` ON DELETE CASCADE with `user_identities_user_idx`.

- [ ] **Step 1: Write the failing tests** (insert with `created_by`/`updated_by` = `'service:test'`, clean up by id in `afterAll`):
  - a contact with phone only inserts, `id` is a v7 uuid, `version` is 1;
  - a second contact with the same `phone_hash` fails with code `23505`; same for `email_hash`; two contacts with NULL email both insert;
  - a `participant` with `contact_id` NULL fails with `23514`; a `service` with NULL inserts;
  - two `participant` accounts on one contact fail with `23505`; a `participant` and a `service` on one contact insert;
  - deleting a contact that an account uses fails with `23503`;
  - a second identity with the same (`provider`, `subject`) fails with `23505`; deleting the account deletes its identity.
- [ ] **Step 2: Run** the integration test → FAIL (relation does not exist).
- [ ] **Step 3: Implement** the schema file (`.default(sql\`uuidv7()\`)` for ids), run `pnpm db:generate:api`, then the comments migration (one `COMMENT ON` per table and column, plain sentences; mark encrypted columns "Encrypted with the PII key").
- [ ] **Step 4: Run** `pnpm --filter api db:migrate:deploy`, the integration test → PASS, `pnpm --filter api db:check:standard` → OK with no new baseline entries, `pnpm db:generate:api` → nothing to migrate, `pnpm --filter api exec tsc --noEmit`, `pnpm --filter api test`.
- [ ] **Step 5: Commit** `feat(api): contact, account and sign-in identity tables`.

# Contacts named on a profile (#1047) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Signals records which contacts a profile names (for example a job posting's hiring manager) as `profile_contact` rows kept in step with the profile's fields, and refuses an action between two profiles whose owners share a contact.

**Architecture:** A per-domain `named_contacts` key in network.json lists the fields that name a contact and the role. One service, `syncProfileContacts`, runs inside the transaction of every item write (create, update, `/admin/participant` update, retire) and makes the `profile_contact` rows match the fields, deleting contacts left with no account and no link. The self-action guard compares owner contacts.

**Tech Stack:** Fastify, Zod, Drizzle, Postgres 17 (partitioned `items`), vitest (unit + `*.integration.test.ts`).

**Spec:** `docs/superpowers/specs/2026-12-21-profile-contact-1047-design.md`

## Global Constraints

- New config key, per domain in `NetworkDomainSchema` (`packages/schemas/src/network_workflow.ts`): `named_contacts: Array<{ role: string; phone?: string; email?: string }>`, optional. `role` matches `^[a-z][a-z0-9_]*$`; each entry has at least one of `phone`/`email`; roles unique within the domain.
- Table `profile_contact`, class **link** in `apps/api/db/table-classes.json`: columns `id uuid` PK (uuidv7), `item_id`, plus whatever else `items`' primary key needs for a foreign key, `contact_id uuid` → `contact.id`, `role text`, `created_at timestamptz`, `created_by text`. No `updated_*`, no `version` (links are added or removed, never edited). Unique (`item_id`, `contact_id`, `role`). Foreign keys on both sides with explicit `ON DELETE` (item side `CASCADE`; contact side `RESTRICT`). Index on `contact_id`.
- Migration through Drizzle (`pnpm db:generate:api`, or `--custom` if the partitioned FK needs raw SQL; read `apps/api/drizzle/README.md`). Next number is `0035`. Never hand-edit a generated migration. `pnpm schema:bundle` and commit `schema.sql`.
- Contacts are found and written only through `apps/api/src/services/accounts/account_store.ts` helpers (`phoneLookupHash`, `emailLookupHash`, `encryptPiiBlob`, `normalizeE164Phone`); a phone or email is never written without its hash. Add the helper you need there (e.g. `findOrCreateContact(tx, { phone?, email? })`) rather than a second copy of the hashing.
- A contact is deleted only when it has no `users` row and no `profile_contact` row, in the same transaction that removed its last link.
- Commits: short Conventional Commits, **no AI attribution**. No bare `git stash`. No Prettier without the repo config. Comments say what the code cannot (AGENTS.md).
- Errors in routes keep the existing shape; this plan adds no route.
- Out of scope: notifying the named contact; the guardian role; showing a posting to its named contact; voice fencing; add/remove routes.

## Review Focus

1. A named field edited from phone A to phone B: link to A removed, A's contact deleted if orphaned, link to B added — and nothing happens when the update does not touch a named field.
2. The named value equals the owner's own phone/email: no link, and no second contact row.
3. A private (encrypted) named field: the plaintext is read before encryption on write; nothing decrypts stored blobs to sync.
4. Two profiles naming the same phone, then one retires: the contact survives (still linked); the second retire deletes it, unless a `users` row uses it.
5. Self-action: two accounts of different `account_type` on one contact are refused with `SELF_ACTION_NOT_ALLOWED`; a remote source (no local snapshot) keeps today's item-id-only check.

---

### Task 1: Config key, table and the sync service

**Files:**
- Modify: `packages/schemas/src/network_workflow.ts` (domain schema + a getter `getDomainNamedContacts(cfg, network, domain)`)
- Modify: `apps/api/db/postgres/schema/contact_account.ts` (or a new `profile_contact.ts` exported from `schema/index.ts`), `apps/api/db/table-classes.json`, migration `0035_*`, `apps/api/db/postgres/schema.sql`
- Modify: `apps/api/src/services/accounts/account_store.ts` (`findOrCreateContact`, `deleteContactIfOrphan`)
- Create: `apps/api/src/services/items/profile_contacts.ts`
- Test: `packages/schemas/src/__tests__/` (config), `apps/api/src/services/items/__tests__/profile_contacts.test.ts` (unit, pure diff logic), `apps/api/src/services/items/__tests__/profile_contacts.integration.test.ts`

**Interfaces:**
- Produces: `syncProfileContacts(tx: Tx, input: { itemId: string; itemNetwork: string; itemDomain: string; ownerAccountId: string; state: Record<string, unknown>; actor: string }): Promise<{ added: number; removed: number; orphansDeleted: number }>` — `state` is the full plaintext item state after the write (public and private fields merged).
- Produces: `removeProfileContacts(tx: Tx, itemId: string): Promise<{ removed: number; orphansDeleted: number }>` (for retire).
- Produces: `planContactLinks(entries: NamedContact[], state: Record<string, unknown>, owner: { phone?: string; email?: string }): Array<{ role: string; phone?: string; email?: string }>` — pure: normalises values, drops invalid ones and ones equal to the owner's contact.

- [ ] **Step 1: Failing config tests.** `named_contacts` accepted with phone only, email only, both; rejected with neither, with a bad `role`, with duplicate roles; absent key → `getDomainNamedContacts` returns `[]`.
- [ ] **Step 2: Implement the schema key and getter;** tests pass.
- [ ] **Step 3: Failing unit tests for `planContactLinks`:** `+919812345678` kept; `98123 45678` normalised or dropped per `normalizeE164Phone`; empty string/absent dropped; value equal to owner phone dropped; email trimmed and lower-cased; entry with both phone and email yields one planned link carrying both.
- [ ] **Step 4: Implement `planContactLinks`;** tests pass.
- [ ] **Step 5: Table + migration + `table-classes.json` + `schema.sql`.** Check `items`' primary key and reference it fully. Run `pnpm schema:bundle:check`.
- [ ] **Step 6: Failing integration tests for `syncProfileContacts` / `removeProfileContacts`:** first sync creates contact + link; re-sync with same state is a no-op (0/0/0); changed phone removes old link, deletes the orphan contact, adds new; contact also used by a `users` row is never deleted; contact linked from two profiles survives one removal; `removeProfileContacts` clears all links and orphans; existing contact found by phone hash is reused, and an email held by another contact is not copied onto a new one.
- [ ] **Step 7: Implement** the store helpers and the service. Lock the contact row (`SELECT … FOR UPDATE`) before the orphan check so a concurrent link insert cannot race the delete; treat a `23503` on delete as "still referenced" and keep the contact.
- [ ] **Step 8:** `pnpm --filter api exec tsc --noEmit`, `pnpm --filter api test`, the new integration file against Postgres. Commit `feat(api): profile_contact table and named-contact sync`.

### Task 2: Wire the sync into every write, retire and the self-action guard

**Files:**
- Modify: `apps/api/src/services/item_service.ts` (`createItemInternal`, `updateItemInternal`), the `/admin/participant` create path if it does not go through `createItemInternal` (`apps/api/src/lib/profile_item.ts`, `apps/api/src/routes/v1/admin/participant.ts`), `apps/api/src/routes/v1/item/lifecycle.ts` (retire transaction)
- Modify: `apps/api/src/routes/v1/network/action/perform_action.ts` (self-action guard) and any bulk perform path sharing it
- Modify: docs — `apps/api/CLAUDE.md` or `.claude/rules/table-design.md` table list, `docs/operations/integrating-dpgs.md` only if aggregator-visible behaviour changes (it should not), network.json docs where `contact_fields` is documented (add `named_contacts`)
- Test: integration tests beside the touched routes/services

**Interfaces:**
- Consumes: `syncProfileContacts`, `removeProfileContacts` from Task 1.
- Produces: `ownersShareContact(exec, accountA: string, accountB: string): Promise<boolean>` (in `account_store.ts`).

- [ ] **Step 1: Failing integration tests:** create of a `named_contacts` domain profile with a hiring-manager phone creates the link (UI create route and `/admin/participant`); update changing the phone moves the link; update not touching named fields issues no link writes; retire removes links and orphans; a domain without the key writes nothing.
- [ ] **Step 2: Implement** — call `syncProfileContacts` inside the existing write transaction, after the state is computed and before it is encrypted (the plaintext merged state), only when the domain declares `named_contacts`; skip the call on an update whose delta touches no named field. Call `removeProfileContacts` in the retire transaction.
- [ ] **Step 3: Failing test for the self-action guard:** owner accounts A (`participant`) and B (`service`, or a second participant row) on one contact → `400 SELF_ACTION_NOT_ALLOWED`; different contacts → allowed; remote source → unchanged behaviour.
- [ ] **Step 4: Implement** `ownersShareContact` and use it in the guard (account equality stays as the first, cheap check).
- [ ] **Step 5: Docs** as listed. `pnpm --filter api spec:dump` (expect no change), typecheck, unit tests, the integration files touched. Commit `feat(api): keep named-contact links in step on every profile write`.

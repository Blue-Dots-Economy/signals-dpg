---
paths:
  - "apps/api/db/**"
  - "apps/api/drizzle/**"
  - "packages/database/**"
---

# Table design

Read this before adding a table, adding or changing a column, constraint or index, or starting to store a new kind of data. `.claude/rules/database-conventions.md` covers *how* migrations are produced; this file covers *what* to store and *how* to shape it.

Some choices are still open with the architect (signals-dpg#1017). They are marked **Pending #1017**. For those, follow the interim rule given, and say in the PR that you did, so the choice can be revisited once it's made. Never settle a pending choice in a feature PR.

## 1. First decide whether it needs a table at all

Work down this list and stop at the first match. Put the answer in the PR description.

1. **An existing table already owns this data.** Add columns there; see the list of tables at the end of this file. Two tables describing the same thing is the most common design mistake.
2. **It is history: an audit trail, "who did what when", counts over time.** Make it an event, not a table. Signals keeps current state; history goes to the event pipeline (outbox: signals-dpg#1024). The exception is records that are legal evidence (consent, reveals of personal data) while there is nowhere else to keep them. Do not add a history or audit table: see the audit rule in the standard.
3. **Another system owns it.** Store only its id, never a copy:
   - Keycloak: credentials and sign-in identities.
   - aggregator-dpg: the org tree and coordinators.
   - signals-search: the search index.
   - notification-service: delivery state.
   - The Exchange adapter: anything cross-network.

   If a copy is unavoidable (the org reference copy), the PR must say how it stays correct: what updates it, how drift is detected, and what happens when it's stale (deny, not allow).
4. **It can be computed from existing tables.** Use a query or a view. Add a cached table only if a measured query is too slow, and only with a rule for rebuilding it and removing rows that no longer apply.
5. **It is configuration** (per network, per domain, per deployment). It goes in `network.json` or an env var, not a table.
6. **Only now: a new table.** It must hold current state that a request needs to decide or answer something.

Never:
- a table per network or domain (partitions do that);
- a generic key/value or "settings" table;
- a JSON column standing in for a relationship that should be a foreign key;
- a new reader or writer on a table the rebuild plans to retire (see the list at the end).

## 2. Rules for every table

The rules live in the shared standard, [`docs/standards/table-standard.md`](../../docs/standards/table-standard.md), which applies to Signals, aggregator-dpg, signals-search and notification-service. Read it before writing the migration. In short:

- **Classify the table first** (entity, link, ledger, reference_copy, read_model, operational, not_a_table) and add it to `apps/api/db/table-classes.json`. CI (`pnpm --filter api db:check:standard`) fails a table that is not listed or breaks a rule.
- **Keys:** uuid v7. Text ids exist only on legacy tables.
- **Entity metadata:** `created_at`, `updated_at` (`timestamptz NOT NULL DEFAULT now()`), `created_by`, `updated_by` (`text`: `account:<uuid>` or `service:<client_id>`, **always set by the server from the verified token, never from the request body**), `version integer NOT NULL DEFAULT 1`, incremented on every update and returned as the ETag.
- **Ledgers** are insert only; the actor is a real foreign key. How the database enforces insert-only is **Pending #1017**: until then no code path may update or delete their rows.
- **Every table:** `timestamptz` only; an index on every foreign key; `COMMENT ON` every table and column; no nullable booleans; no key–value tables; no JSON in `text`; a retention rule; one owner.
- **Personal data:** classify each column (none, public, private, sensitive). Private and sensitive values are encrypted with the crypto in `packages/auth` and looked up through a keyed hash; never copied into snapshots, events, logs, metrics or the search index. The key-id format is **Pending #1017**.
- **Audit:** no new audit tables. Existing ones stay as ledgers until telemetry runs everywhere.
- **Partitioning:** only `items`, `item_actions` and `action_events`, by network, through a custom migration. On partitioned tables, indexes start with the partition key.
- **Existing rule breaks** are fixed when the table next changes; CI keeps them in the baseline in `table-classes.json`.

## 3. Changing an existing table

- **Expand, then contract, across releases:**
  1. Add the new column as nullable or with a default.
  2. Backfill it.
  3. Switch reads and writes.
  4. Enforce `NOT NULL` or the constraint.
  5. Drop the old column in a later release.

  Never rename or drop a column in the same release as the code that stops using it: a rollback must still work.
- **Backfills:** a deterministic backfill that applies to every instance goes in the migration. Fixes for one instance's data go to the adhoc-scripts repo, never to a release branch.
- **Lock impact:** check it before changing `items`, `item_actions` or `action_events`; they are large and partitioned.
- **Generated vs custom migrations:** see `database-conventions.md` and `apps/api/drizzle/README.md`.

## 4. PR checklist for any schema change

Copy this into the PR description:

- [ ] Section 1: which step justified a new table, or which existing table now holds the data
- [ ] Table class named and added to `apps/api/db/table-classes.json`; standard metadata, `timestamptz`, uuid v7 key (or why not)
- [ ] Foreign keys, unique and check constraints; `ON DELETE` choices explained
- [ ] Each index tied to a named query
- [ ] Personal-data class of each new column; encryption and lookup if private
- [ ] Retention rule; the delete/retire path reaches the table
- [ ] Expand/contract steps if existing data or callers are affected; rollback is safe
- [ ] Any **Pending #1017** choice followed with the interim rule and called out
- [ ] `## Table change` section of the PR filled: ER diagram and data-model note (sign-off gate). The `table-change-gate` workflow fails the PR without it (`No table change: <reason>` when nothing changes), and CODEOWNERS requests tech lead or architect review
- [ ] `docs/operations/migrations.md` and the list below updated if a table was added or retired

## Existing tables

Check here before adding a table. The planned direction comes from the rebuild design sign-off (#1017); don't build new dependencies on tables marked retire or events.

| Table | Holds | Planned direction |
|---|---|---|
| `contact` | One row per person's phone or email (at least one); encrypted, found by keyed hash | Keep (signals-dpg#1019) |
| `users` | Accounts, one per contact per type; encrypted name | Keep; ownership columns move with the profile-ownership Story (signals-dpg#1019) |
| `user_identities` | Sign-in identity (provider, subject) to account | Keep (signals-dpg#1019) |
| `organization` | Orgs (aggregator, network service) and default-aggregator bindings | Keep as a reference copy of aggregator-dpg's orgs (signals-dpg#1023); `synced_at`, `source_version` (signals-dpg#1094, done) |
| `member` | User–org membership | Retire once membership comes from the token |
| `apikey` | Service API keys | Retire once services use Keycloak tokens (signals-dpg#1021) |
| `items` | Profiles and listings (partitioned) | Keep, changed: owner account `created_by` and custodian `custodian_org_id` (signals-dpg#1023, done) and `custodian_coordinator_id`, both aggregator-dpg ids with no foreign key (signals-dpg#1264, done); `updated_by`, `version` (signals-dpg#1093, done); `verification_status`, `source_id` (#929) |
| `item_actions` | Connections between items and their current status (partitioned) | Keep; actors from the token, `created_by`/`updated_by`/`version` (signals-dpg#1093, done) |
| `action_events` | History of action changes (partitioned) | Keep as a ledger; action history stays in Signals |
| `item_search` | Search index (owned by signals-search) | Definition moves to signals-search |
| `item_metrics` | Dashboard counts per org | Cache, or computed live; analytics later; `timestamptz` (signals-dpg#1094, done) |
| `consent_record` | Consent ledger (append-only) | Keep; record who captured it and for whom; `timestamptz` (signals-dpg#1094, done) |
| `minor_guardian` | Guardian of an under-18 account (encrypted) | Retire: the guardian's account owns the minor's profile; a guardian contact is a `profile_contact` row |
| `pii_reveal_audit` | Reveals of personal data | Stays a ledger until telemetry runs everywhere, then moves to telemetry; `created_at`, `timestamptz` (signals-dpg#1094, done) |
| `aggregator_default_audit` | Changes to the default aggregator (database trigger) | No new rows since the default moved to `DEFAULT_AGGREGATORS` config (signals-dpg#1264); drop in a later release. Stays a ledger until telemetry runs everywhere, then moves to telemetry; `created_at`, `timestamptz` (signals-dpg#1094, done) |
| `item_verification` | Signed verification record per profile (#929) | Keep, changed: one row per profile, uuid v7, foreign key to `items` (signals-dpg#1014) |
| `profile_contact` | Link (class `link`): a contact named on a profile, with a role, kept in step with the domain's `named_contacts` fields. Holds no personal data itself; removed on retire and delete, and a contact left with no account and no link is deleted with it (signals-dpg#1047) | Keep (signals-dpg#1023) |
| `outbox` (planned) | Events written in the same transaction as the change | New operational table (signals-dpg#1024) |

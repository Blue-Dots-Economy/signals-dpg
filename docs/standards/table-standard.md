# Table standard

One standard for every table in Signals-DPG, aggregator-dpg, signals-search and notification-service. It applies to every new table and to every table that changes. Each repo's rules point here.

Where this standard lives long term (a repo or the docs site) is still open with the architect (**Pending #1017**). Until then this file is the source.

## Classify the table first

Every table belongs to exactly one class. The class decides its rules. Name the class in the PR.

| Class | Use it for | Examples |
|---|---|---|
| `entity` | Current state that people or services edit | `account`, `contact`, `items`, `item_actions`, `item_verification` |
| `link` | A pair of records joined with a role, added or removed but never edited | `profile_contact` |
| `ledger` | Facts that are recorded once and never changed | `consent_record`, `action_events` |
| `reference_copy` | A local copy of data another service owns | `organization` (from aggregator-dpg) |
| `read_model` | Data built from other tables and rebuildable at any time | `item_search`, `item_metrics` |
| `operational` | Working state for the system itself: jobs, outbox, idempotency keys | `outbox`, `bulk_uploads`, `dashboard_export_job` |
| `not_a_table` | Audit trails, configuration, anything you can compute | telemetry, `network.json`, a query or view |

Signals keeps its class list in `apps/api/db/table-classes.json`; CI fails a table that is not listed.

## Rules per class

**entity**
- Primary key: uuid v7.
- Natural unique keys enforced in the database (`UNIQUE`), never only in code.
- Columns: `created_at`, `updated_at` (`timestamptz NOT NULL DEFAULT now()`); `created_by`, `updated_by` (`text`: `account:<uuid>` or `service:<client_id>`, set by the server from the verified token); `version integer NOT NULL DEFAULT 1`, incremented on every update and returned as the ETag.
- Retired by a state column, not by deleting the row, while other rows refer to it.

**link**
- `UNIQUE (a, b, role)`.
- A foreign key on both sides, each with an explicit `ON DELETE`.
- Columns: `created_at`, `created_by` only. Rows are added or removed, never updated.

**ledger**
- Insert only. No code path updates or deletes a row.
- Columns: `created_at` plus an ordering column.
- The actor is a real foreign key to the account, because the actor is part of the fact.
- How the database enforces "insert only" (revoked `UPDATE`/`DELETE`, a trigger, or both) is **Pending #1017**. Until then, the app's code must never update or delete, and the PR says so.

**reference_copy**
- Columns: the source id (unique), `source_version`, `synced_at`.
- No local edits. The PR says what updates it, how drift is found, and what happens when it is stale (deny, not allow).

**read_model**
- Rebuildable from its source at any time; the rebuild path is written down.
- One writer. Records the source version it was built from.

**operational**
- A written cleanup rule (time to live).
- An index on the status column.
- No personal data where it can be avoided.

**not_a_table**
- Audit and history go to telemetry through the telemetry library and are never lost.
- Configuration goes in `network.json` or an environment variable.
- Anything computable is a query or a view.

## Rules for every table

- Names: snake_case; never a SQL reserved word.
- Time: `timestamptz` only.
- An index whose leading columns are the foreign key, for every foreign key.
- `COMMENT ON` every table and every column.
- No nullable booleans: a missing value is a third state, so use `NOT NULL DEFAULT` or a status column.
- No key–value (entity-attribute-value) tables and no "settings" tables.
- No JSON stored in a `text` column; use `jsonb`, and never in place of a foreign key.
- Personal data: classify each column as none, public, private or sensitive. Private and sensitive values are encrypted and looked up through a keyed hash.
- Retention: each table has a written rule: keep (with the reason), anonymise or delete.
- Least privilege: the app's database role cannot change the schema.
- One owner: one service owns each table's rows and its DDL (for example, signals-search owns `item_search`).
- Nothing references a contact without a foreign key, so orphan contacts can be found and deleted.

## Audit tables until telemetry runs everywhere

Existing insert-only audit tables (aggregator-dpg `iam_audit`, `campaign_pii_audit`; Signals `pii_reveal_audit`, `aggregator_default_audit`) stay as ledgers until telemetry runs in every environment, then move to telemetry. Do not add new audit tables meanwhile.

## Existing tables that break a rule

They are fixed when the table next changes, not in a separate clean-up. In Signals, CI keeps them in a baseline (`apps/api/db/table-classes.json`) and fails only on new breaks.

## Sign-off gate

A pull request that creates or alters a table needs all three before it merges:

1. **ER diagram**: a Mermaid `erDiagram` of the changed tables and their neighbours, in the PR's `## Table change` section.
2. **Data-model note** in the same section: class, owner service, personal-data class per column, retention rule, and why no existing table fits.
3. **Approval** from the tech lead or the architect. CODEOWNERS on the schema and migration paths requests it, and a CI check fails the PR when the section is missing.

A change on those paths that does not change a table (a comment, a renamed file) says `No table change: <reason>` in the section instead.

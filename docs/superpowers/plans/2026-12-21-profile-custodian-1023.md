# Profile custodian (#1023) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** every profile names its custodian org next to its owner account, metrics count by custodian, and one profile can be moved to another custodian without moving the person's other profiles.

**Architecture:** `items.custodian_org_id` (FK `organization`) is set at create time from the owner's `users.onboarded_by_org_id` (read after default-aggregator tagging, same transaction) and backfilled the same way. Per-profile readers (metrics, dashboard, export, staleness, participant decrypt, acting-actor scope, verification attach) read the custodian. A new move endpoint changes only that column, inside one transaction, then publishes the item event and a custodian-changed event.

**Tech Stack:** Fastify + Zod + Drizzle, Postgres 17 (partitioned `items`), vitest.

**Spec:** design sign-off, item 2 (`local_docs/2026-12-17-signals-rebuild-decision-doc.md`, outside this repo; D2 one custodian per profile, D3 one owner account per profile); Story signals-dpg#1023, Tasks #1045 and #1048. Base branch: `feat/1044-drop-user-table` (#1083): needs `items.created_by` as a uuid FK to `users`.

## Global Constraints

- **Owner account = `items.created_by`** (uuid, FK `users`, NOT NULL since #1044). No second owner column.
- **`items.custodian_org_id`**: `text`, FK `organization(id)` ON DELETE NO ACTION, **nullable** (a self-registered person with no default aggregator has no custodian), indexed `(custodian_org_id, item_domain)`. Column comment says what it is.
- `items` is a custom (partitioned) table: its DDL change is a `drizzle-kit generate --custom` migration; the Drizzle ref table in `packages/database/src/drizzle_ref_tables/items.ts` gets the column. Regenerate `schema.sql` (`pnpm schema:bundle`); parity and standard checks stay green.
- `users.onboarded_by_org_id` stays: it is the account's write-once "onboarded by" fact (single-domain lock, default-aggregator tagging). It is no longer read to decide which org a profile belongs to.
- `item_metrics.onboarded_by_org_id` keeps its name; its value comes from `items.custodian_org_id`.
- Move authorisation until the org tree lands (#1046, architect's open choice): only the aggregator-dpg service caller (the same trust path as its other writes, `x-acting-org-id`) may move; aggregator-dpg checks the tree. No tree logic in Signals.
- Events are published **after** commit. Event payloads carry ids only.
- Commits: one-line Conventional Commits, no AI attribution.

## Review Focus

1. A person with two profiles: moving one leaves the other's custodian, metrics row and dashboard count unchanged.
2. A profile created by an aggregator on behalf gets that aggregator as custodian; a self sign-up gets the default aggregator if one is configured, else NULL.
3. A move to an unknown or inactive org, or of a retired profile, is refused with a 4xx and changes nothing.
4. The backfill leaves no profile with NULL custodian whose owner has an `onboarded_by_org_id`.
5. Readers that scope an aggregator's view of profiles (decrypt, acting actor, export, dashboard) follow the custodian after a move: the old org loses access, the new one gains it.

---

### Task 1: Custodian on every profile (#1045)

**Files:**
- Create: custom migration `custodian_org_id` (column, FK, index, comment, backfill `UPDATE items i SET custodian_org_id = u.onboarded_by_org_id FROM users u WHERE u.id = i.created_by AND i.custodian_org_id IS NULL`)
- Modify: `packages/database/src/drizzle_ref_tables/items.ts`, `apps/api/src/services/item_service.ts` (create sets it), `apps/api/src/services/metrics/recompute.ts` and `staleness.ts` (scope by `items.custodian_org_id`), `apps/api/db/table-classes.json` if it lists columns, `schema.sql`, `.claude/rules/table-design.md` (items row)
- Test: integration — create on behalf → custodian = acting aggregator; self sign-up with/without default aggregator; backfill on a pre-migration row; recompute counts by custodian (a profile whose custodian differs from the owner's `onboarded_by_org_id` is counted under the custodian).

- [ ] Write the tests → FAIL. Implement → PASS. Run api tsc, `pnpm --filter api test`, the metrics/dashboard integration tests, `schema:bundle:check`, `db:check:standard`, `db:check:parity`.
- [ ] Commit `feat(api): store the custodian org on every profile`.

### Task 2: Move a profile to another custodian (#1048)

**Files:**
- Create: route `POST /api/v1/item/custodian` (body: `item_network`, `item_domain`, `item_type`, `item_id`, `to_org_id`), schema in `packages/schemas`, service `services/items/move_custodian.ts`
- Modify: per-profile readers to use the custodian: `routes/v1/admin/participant_decrypt.ts`, `routes/v1/action/_resolve_acting_actor.ts`, `services/verification/attach.ts`, `routes/v1/admin/participant_read.ts`, `routes/v1/aggregator/export.ts` (via item_metrics), `routes/v1/aggregator/dashboard.ts`
- Test: integration for Review Focus 1, 3 and 5; unit for the route's auth (non-aggregator-service caller → 403).

- [ ] Write the tests → FAIL. Implement: one transaction updates `custodian_org_id` (and `updated_at`), marks that item's metrics row stale/recomputes it for both orgs; after commit publish the item `upsert` event and a `custodian_changed` event (existing event publisher; ids only). Verification stays as it is (aggregator-dpg#943 decision). → PASS.
- [ ] `pnpm --filter api spec:dump`; API standard lint clean (new route follows `docs/standards/api-standard.md`: problem+json errors, idempotent on same target).
- [ ] Commit `feat(api): move one profile to another custodian`.

## Not in this plan

- #1046 (Signals' copy of the org tree): the mechanism is the architect's open choice.
- #1047 (profile contacts): needs product answers first — how a named contact is identified on a profile (explicit API or a schema marker on contact fields) and whether the contact is notified.

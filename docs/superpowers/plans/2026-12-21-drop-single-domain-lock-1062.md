# Drop the single-domain lock (#1062, part 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a person may hold profiles in more than one domain; each new profile's custodian comes from that profile's own domain, not from the account.

**Architecture:** the lock (`services/items/single_domain_lock.ts`, `users.domains`) existed because PII tenancy was per account. Since #1023 every reader scopes by `items.custodian_org_id`, so the lock is no longer needed. The create path stops enforcing it and resolves the custodian per profile. `/api/v1/user/domains` stays (the UI still calls it) but no longer refuses a second domain; retiring it is the UI PR's job.

**Tech Stack:** Fastify + Zod + Drizzle, Postgres 17, vitest.

**Spec:** sign-off decision 2026-12-18 (`local_docs/2026-12-17-signals-rebuild-decision-doc.md`, outside this repo): "the single-domain lock (`/user/domains`) is dropped (custodian is per profile)". Story signals-dpg#1059, Task #1062. Base: `feat/1023-profile-custodian` (#1085).

## Global Constraints

- **Custodian at create, per profile:** created by an aggregator acting on behalf → the acting aggregator org; otherwise (self sign-up, voice/network_service without an aggregator acting org) → the `custodian_org_id` of the person's newest non-retired profile in the same `(item_network, item_domain)` when one exists and is non-NULL (so a second profile stays with the org already looking after the person, including one custody was moved to); else the default aggregator bound to that `(network, domain)`; else `NULL`. Read inside the insert statement. Never the account's `users.onboarded_by_org_id`, which may have been set for a different domain.
- **`users.domains` follows creates:** every item create appends the profile's domain (no duplicates, the same helper `POST /user/domains` uses) in the create transaction, so the UI's domain picker and sign-in domain gate stay accurate.
- `users.onboarded_by_org_id` stays write-once and account-level (first org that onboarded the person). Default-aggregator tagging keeps its current account-level behaviour, but its tag-time CTE must only fill custodians of profiles **in the domain whose default it tagged**.
- No new `DOMAIN_LOCKED` refusals anywhere. The error code stays defined only if the UI still references it; the API never sends it.
- `POST /api/v1/user/domains` keeps its request/response shape (add-only `/v1`): it records the domain in `users.domains` (append, no duplicates) and answers 200 for a second domain instead of 403. `GET` returns the list.
- Profile limits (`profile_limits`, `MAX_PROFILES_PER_USER`) stay per domain as today.
- Commits: one-line Conventional Commits, no AI attribution.

## Review Focus

1. A person with a profile in domain A (custodian = A's default) creates a profile in domain B: 201, custodian = B's default (or NULL), A's profile unchanged.
2. An aggregator acting on behalf creates a profile: custodian = that aggregator; account-level fields stay with the onboarding org (#1023's `ACCOUNT_NOT_OWNED_BY_ORG` rule unchanged). Proven at service level (`createItemInternal` with `acting_aggregator_org_id`). Through `/admin/participant`, a different aggregator registering a person onboarded elsewhere still gets `owned_elsewhere` until the account-ownership decision (#943/#1046); that path is out of scope here.
3. Default-aggregator tagging for domain B never changes the custodian of the person's domain-A profiles.
4. `POST /user/domains` with a second domain: 200, both domains listed; repeat: 200 no-op.
5. UI: `apps/ui` still builds and its domain picker keeps working against the relaxed endpoint (no UI change in this PR; note any UI copy that now lies, for the UI PR).

---

### Task 1: Drop the lock and resolve the custodian per profile

**Files:**
- Modify: `apps/api/src/services/item_service.ts` (remove `assertSingleDomain` from create; custodian resolution), `apps/api/src/services/items/single_domain_lock.ts` (keep only what `/user/domains` needs: append-a-domain; delete the rest), `apps/api/src/routes/v1/user/user_domains.ts` (no refusal), `apps/api/src/routes/v1/item/create_item.ts` and `routes/v1/admin/participant.ts` (stale `DOMAIN_LOCKED` handling/comments), `apps/api/src/services/aggregator/default_aggregator.ts` (tag CTE scoped to the tagged domain), root `CLAUDE.md` and `.claude/rules/*.md` text that describes the lock.
- Test: integration — Review Focus 1–4; update existing lock tests to the new behaviour (delete tests that only assert the lock).

- [ ] Write the tests → FAIL. Implement → PASS.
- [ ] api tsc, `pnpm typecheck` (ui too), `pnpm --filter api test`, touched integration files, `pnpm --filter api spec:dump` (expect no change or description-only; any removed response is a breaking change — keep shapes).
- [ ] Commit `feat(api): drop the single-domain lock; custodian follows the profile's domain`.

## Not in this plan

- Retiring `/user/domains` and the UI domain gate (UI PR, with #1061's consent rebuild).
- The other #1062 retirements (aggregator upsert, decrypt, consent pre-login lookups, event store): each needs its replacement first.

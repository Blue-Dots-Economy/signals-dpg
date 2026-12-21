# OPA permission check for forwarded tokens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every forwarded coordinator call is checked against aggregator-dpg's role policy in OPA before the route runs.

**Architecture:** The forwarded token's `roles` claim is parsed onto `request.forwarded_user`; `auth_middleware` asks OPA (`/v1/data/signals/decision`) whether those roles grant the route's declared capability, failing closed when OPA has no answer.

**Tech Stack:** Fastify, Zod, vitest, native `fetch`.

**Spec:** `docs/superpowers/specs/2026-12-21-opa-permission-check-1052-design.md`

## Global Constraints

- New env vars go in BOTH `packages/config/src/secrets.ts` and `turbo.json` (`.claude/rules/env-vars.md`).
- `OPA_URL` default empty; `OPA_TIMEOUT_MS` default `500`. `KEYCLOAK_FORWARDED_CLIENTS` set with `OPA_URL` empty fails startup.
- OPA query path exactly `/v1/data/signals/decision`; input exactly `{ roles, capability }`; result `{ allow: boolean, reasons: string[], mode: 'log' | 'enforce' }`.
- Error codes exactly `PERMISSIONS_UNAVAILABLE` (503) and `CAPABILITY_NOT_HELD` (403), same response shape as `FORWARDED_ROUTE_NOT_ALLOWED` (`{ code, error, message }`).
- Only forwarded callers are checked; no other caller makes an OPA call.
- No `any`, no `as` casts (validate with Zod), no AI attribution in commits, no Prettier run, no `.env*` edits.
- Logs never carry phone, email, name or the raw token.

## Review Focus

- OPA returns 200 with no `result` (bundle not loaded yet) → 503, not allow.
- OPA slow past the timeout → 503, request not left hanging.
- `roles` claim is a single string, absent, or holds `acting:<id>:<role>` entries → only plain roles are sent; absent sends `[]` (policy refuses).
- A service-token or cookie caller on a capability route → no OPA call, behaviour unchanged.
- Log mode refusal → request continues, one warn log without personal data.

---

### Task 1: Forwarded roles, OPA client, check in auth_middleware, config, Sonar fix, docs

**Files:**
- Modify: `apps/api/plugins/auth/resolve_session.ts` (`resolveForwardedSession`), the `forwarded_user` type declaration (where `forwarded_user?:` is declared)
- Create: `apps/api/src/services/authz/opa_decision.ts`, `apps/api/src/services/authz/__tests__/opa_decision.test.ts`
- Modify: `apps/api/plugins/auth/auth_middleware.ts` (+ its unit tests)
- Modify: `packages/config/src/secrets.ts`, `turbo.json`, config tests; `apps/api/src/config.ts` if config is re-exported there
- Modify: `apps/api/src/utils/keycloak_token.ts` (complexity only)
- Modify: `apps/api/src/middleware/__tests__/forwarded_token.integration.test.ts`
- Docs: `.claude/rules/auth-model.md`, `apps/api/CLAUDE.md`, `docs/operations/integrating-dpgs.md`

**Interfaces:**
- Produces: `forwarded_user.roles: string[]`; `checkCapability(input: { roles: string[]; capability: Capability }, log: FastifyBaseLogger): Promise<CapabilityDecision>` where `CapabilityDecision = { kind: 'decision'; allow: boolean; reasons: string[]; mode: 'log' | 'enforce' } | { kind: 'unavailable'; reason: string }`. `Capability` from `src/plugins/route_access.ts`.

- [ ] **Step 1: Failing tests for roles parsing** — in the resolve_session tests: claim `['coordinator','acting:abc:org_admin','coordinator','']` → `forwarded_user.roles` equals `['coordinator']`; claim `'org_admin'` → `['org_admin']`; no claim → `[]`; claim `42` → `[]`.
- [ ] **Step 2: Failing tests for `checkCapability`** (inject `fetch` via `vi.stubGlobal` or a parameter): 200 `{result:{allow:true,reasons:[],mode:'enforce'}}` → decision allow; posts to `${OPA_URL}/v1/data/signals/decision` with body `{"input":{"roles":["coordinator"],"capability":"profiles.view"}}`; 200 `{}` → `unavailable`; 200 `{result:{allow:'yes'}}` → `unavailable`; 500 → `unavailable`; fetch rejects → `unavailable`; a fetch that never resolves aborts after `OPA_TIMEOUT_MS` → `unavailable`.
- [ ] **Step 3: Failing tests in auth_middleware** for a forwarded caller on a capability route: unavailable → 503 `PERMISSIONS_UNAVAILABLE`; enforce deny → 403 `CAPABILITY_NOT_HELD` and handler not reached; log deny → continues and one warn log `capability_check_would_refuse` with no email/phone/name; allow → continues; non-forwarded service bearer → `checkCapability` never called. Also: route's capability is the one sent.
- [ ] **Step 4: Failing config tests** — `OPA_URL`/`OPA_TIMEOUT_MS` defaults; `KEYCLOAK_FORWARDED_CLIENTS='aggregator-portal:aggregator-dpg'` with empty `OPA_URL` throws naming both vars.
- [ ] **Step 5: Run them, watch them fail.** `pnpm --filter api exec vitest run <files>`; `pnpm --filter @dpg/config test` (or the package's filter name). Expected: FAIL.
- [ ] **Step 6: Implement** the roles parse, `opa_decision.ts` (AbortController for the timeout; Zod for the result), the middleware branch (capability read with the existing `RouteAccessSchema` parse — refactor `isCapabilityRoute` to return the capability or `undefined`), config vars in both places plus the startup check.
- [ ] **Step 7: Sonar fix** — extract the forwarded-client branch of `verifyKeycloakToken` into a helper so its Cognitive Complexity is ≤ 15; existing keycloak_token tests pass unchanged.
- [ ] **Step 8: Integration test** — in `forwarded_token.integration.test.ts`, start a tiny local HTTP server as fake OPA (node `http`, random port, set `OPA_URL`): allow → `/api/v1/admin/participant` 200 as before; deny+enforce → 403 `CAPABILITY_NOT_HELD`; server stopped → 503 `PERMISSIONS_UNAVAILABLE`. Existing cases keep passing.
- [ ] **Step 9: Docs** — update the three docs listed under Files to describe the check, the two errors, roles from the token, and the startup rule.
- [ ] **Step 10: Verify.** `pnpm typecheck` → exit 0; `pnpm --filter api test` → all pass; config package tests pass; forwarded integration file on Postgres+Redis passes (remove containers you start); `pnpm spec:dump` leaves `openapi.json` unchanged or with only documented error additions.
- [ ] **Step 11: Commit** — `feat(api): check forwarded coordinator permissions through OPA` (plus a separate `refactor(api): …` commit for the Sonar fix is fine). No AI attribution.

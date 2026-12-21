# Forwarded coordinator token Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Signals accepts a coordinator's forwarded aggregator-portal token and takes the acting org from it.

**Spec:** docs/superpowers/specs/2026-12-21-forwarded-coordinator-token-1054-design.md

## Global Constraints

- New env var `KEYCLOAK_FORWARDED_CLIENTS` (pairs `<user client>:<service client>`, comma-separated, default empty) added in `packages/config/src/secrets.ts` **and** `turbo.json` (`.claude/rules/env-vars.md`), parsed into `keycloakConfig.forwarded_clients` in `apps/api/src/config.ts`; a malformed pair fails startup.
- Forwarded token accepted only when `azp` ∈ forwarded user clients AND `aud` includes `keycloakConfig.api_client_id`.
- Session and service client lists unchanged; `isServiceAccountToken` must stay false for a forwarded token.
- Caller = the paired service account (via the existing service-account resolution by client id); `request.forwarded_user = { sub, user_id, azp }`, bound onto the request logger; never used to authorise.
- Acting org from the token for a forwarded caller in every `ACTING_ORG_SOURCE` mode: exactly one org, no `*`; mismatched header → 403 `ACTING_ORG_NOT_GRANTED`; no grant / many / wildcard → 403 `ACTING_ORG_CLAIM_MISSING`.
- `resolveServicePrincipal` returns no principal for a forwarded caller.
- New error `401 FORWARDED_TOKEN_REJECTED`. No table change. No `as`, no `any`.

## Review Focus

1. A forwarded-client token with only `aud signals-ui` (no `signals-api`) is refused, not taken as a session or service.
2. A forwarded token whose grant is `['*']` or two orgs is refused, even under `ACTING_ORG_SOURCE=header`.
3. With `KEYCLOAK_FORWARDED_CLIENTS` empty, every existing path behaves exactly as before.
4. A forwarded caller cannot pass `CUSTODIAN_MOVE_CLIENT_IDS` / `GEO_RESOLVE_CLIENT_IDS`, nor `/api/v1/item/custodian`.
5. A forwarded user client id that also appears in the session or service list is rejected at startup.

### Task 1: Accept forwarded coordinator tokens

**Files:** `packages/config/src/secrets.ts`, `turbo.json`, `apps/api/src/config.ts`, `apps/api/src/utils/keycloak_token.ts`, `apps/api/plugins/auth/resolve_session.ts`, `apps/api/src/middleware/acting_org.ts` (and `acting_org_optional.ts` if it reads the grant), `apps/api/src/utils/service_principal.ts`, Fastify request type augmentation, `.claude/rules/auth-model.md`, `docs/operations/integrating-dpgs.md`, `.env.example` is NOT edited (the user adds the var).

Tests first (watch each fail): unit tests beside each file for every Global Constraint and Review Focus line; an `auth_middleware`/route-level test that a forwarded token reaches an `/admin/*` route with `request.acting_org` = the token's org and that a mismatched header gets 403.

Commit: `feat(api): accept a forwarded coordinator token and take the acting org from it`

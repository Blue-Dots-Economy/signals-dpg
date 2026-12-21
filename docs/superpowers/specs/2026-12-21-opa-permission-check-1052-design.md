# Permission check for forwarded coordinator tokens through OPA (#1052)

Story #1022, epic TE-REBUILD. Builds on #1054 (forwarded coordinator token, merged as #1089).

## Why

Since #1054 a coordinator's forwarded token tells Signals which org it acts for, but not what the coordinator may do there: any coordinator of an aggregator may call every capability route. aggregator-dpg already decides that (roles → permissions) with OPA. Signals asks the same policy instead of keeping its own copy.

## Decided

- Roles come from the forwarded token's `roles` claim, which aggregator-dpg keeps in step with its database. Plain entries are the coordinator's roles in their own org; entries with a `:` (`acting:<id>:<role>`, an owner acting as a coordinator) are dropped, because an owner never calls Signals.
- No role is inherited from a parent org.
- aggregator-dpg serves the policy, the role catalogue and the org tree as one OPA bundle (aggregator-dpg#1270), including the entry rule `signals.decision`. Signals runs an OPA sidecar that polls it; Signals only queries OPA.
- Only forwarded callers are checked. Service-token, api-key and cookie callers are unchanged.

## What changes

1. **Roles on the request.** `resolveForwardedSession` adds `roles: string[]` to `request.forwarded_user`: the `roles` claim (a string or an array of strings), keeping only non-empty entries without `:`, de-duplicated. A missing or malformed claim gives `[]`.
2. **OPA client** (`apps/api/src/services/authz/opa_decision.ts`): `checkCapability({ roles, capability })` posts `{ input: { roles, capability } }` to `${OPA_URL}/v1/data/signals/decision` with `OPA_TIMEOUT_MS`, and validates the `result` with Zod: `{ allow: boolean, reasons: string[], mode: 'log' | 'enforce' }`. It returns a discriminated union: `{ kind: 'decision', allow, reasons, mode }` or `{ kind: 'unavailable', reason }` (network error, timeout, non-2xx, missing or malformed `result` — a missing `result` means no bundle loaded yet).
3. **Where it runs: `auth_middleware`**, right after the `FORWARDED_ROUTE_NOT_ALLOWED` check, for every forwarded caller (they only reach capability routes). No route needs editing, and no capability route can skip it.
   - `unavailable` → `503 PERMISSIONS_UNAVAILABLE` (fail closed, in every mode).
   - `allow: false` and `mode: 'enforce'` → `403 CAPABILITY_NOT_HELD`, message naming the capability; `reasons` are logged, not returned.
   - `allow: false` and `mode: 'log'` → log `capability_check_would_refuse` (capability, roles count, reasons, forwarded `sub`) at warn and continue.
   - `allow: true` → continue.
   - Logs carry no personal data: no phone, email or name.
4. **Config** (`packages/config/src/secrets.ts` and `turbo.json`, together): `OPA_URL` (URL, default empty) and `OPA_TIMEOUT_MS` (int, default 500). If `KEYCLOAK_FORWARDED_CLIENTS` is set and `OPA_URL` is empty, startup fails with a message naming both.
5. **Sonar fix carried from #1089:** `verifyKeycloakToken` (`apps/api/src/utils/keycloak_token.ts`) has Cognitive Complexity 16 > 15. Move the forwarded-client branch into a helper; behaviour unchanged.
6. **Docs:** `.claude/rules/auth-model.md` (the forwarded-token paragraph), `apps/api/CLAUDE.md` ("the preHandlers still enforce it until the OPA check lands" sentence), `docs/operations/integrating-dpgs.md` (the coordinator needs the role; new errors), `.env.example` is the user's to edit.

No table change. No new route, so `openapi.json` should not change; error codes on existing routes are documented where those routes list errors.

## Out of scope

- The bundle endpoint and the `signals.decision` rule (aggregator-dpg#1270).
- The OPA sidecar in the Signals chart (bluedots-automation; a ticket follows).
- Moving service-token callers onto OPA; rollups through the org tree (#1060).
- Local docker compose OPA (tests fake the HTTP call).

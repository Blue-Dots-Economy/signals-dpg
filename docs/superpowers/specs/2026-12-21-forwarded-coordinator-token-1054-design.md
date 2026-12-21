# Acting org from a forwarded coordinator token (#1054)

Story #1021 (Keycloak tokens for every caller), epic bluedots-program#41. Architect decision 2026-12-21: aggregator-dpg forwards the logged-in coordinator's Keycloak token to Signals (option A).

## Why

Today aggregator-dpg calls Signals with one service token whose acting-org grant is every org, and names the org in `x-acting-org-id`. Signals cannot tell which org a call is really for. A coordinator's own token names exactly one org (`signals_acting_orgs` from `signalstack_org_id`), so Signals can take the org from the token.

## What changes (Signals only)

1. **New setting `KEYCLOAK_FORWARDED_CLIENTS`**: a list of `<user client id>:<service client id>` pairs, empty by default, e.g. `aggregator-portal:aggregator-dpg`. Empty means the path is off and behaviour is unchanged.
2. **Token check.** A user token is accepted on the bearer channel only when its `azp` is a configured forwarded client **and** its `aud` includes `KEYCLOAK_API_CLIENT_ID` (`signals-api`). Neither the session-client list nor the service-client list changes, so a portal token is never a human session and never a service account.
3. **Who the caller is.** The request runs as the paired service account (the same account aggregator-dpg's service token resolves to today), so no account is created and nothing a coordinator does creates a participant. The coordinator is recorded on the request for audit and logs (`request.forwarded_user`: Keycloak `sub`, the `user_id` claim, the `azp`), never used for authorisation.
4. **Acting org.** For a forwarded token the org always comes from the token, whatever `ACTING_ORG_SOURCE` says:
   - the grant must hold exactly one org and no wildcard, else `403 ACTING_ORG_CLAIM_MISSING`. This is checked in the auth layer, before the caller is set, so it holds on every route;
   - a header naming a different org is refused with `403 ACTING_ORG_NOT_GRANTED`; a missing header is fine;
   - the org must be an `aggregator`; a `network_service` org gets `403 ACTING_ORG_TYPE_NOT_ALLOWED` (network admins keep the service token until network-admin powers are decided);
   - the existing org checks (exists, allowed type, service member) still run.
5. **Routes.** A forwarded token may call only a route whose `config.rbac` names a capability (acting for an org, so `acting_org` runs). Any other rule (`signed_in`, `service`, `public`, `peer`) or none gets `403 FORWARDED_ROUTE_NOT_ALLOWED` in the auth middleware.
6. **Service-only allowlists stay closed.** `resolveServicePrincipal` (custodian move, geocoding) does not treat a forwarded token as its paired service, so `CUSTODIAN_MOVE_CLIENT_IDS` and `GEO_RESOLVE_CLIENT_IDS` still refuse it.

The service token with the header keeps working unchanged. It is narrowed later (QR registration only) once aggregator-dpg switches (aggr#1262).

## Out of scope

- Keycloak mappers on `aggregator-portal` (bluedots-automation) and aggregator-dpg forwarding the token: they ship with aggr#1262.
- Coordinator accounts in Signals and per-coordinator permissions: #1052 decides where permissions come from.
- An owner acting as their own coordinator: open with the architect (the owner's token carries no org).
- Jobs (offline token) and QR registration (narrowed service token): recommended, awaiting the architect.

## Errors

New: `401 FORWARDED_TOKEN_REJECTED` for a forwarded-client token without the Signals audience, and `403 FORWARDED_ROUTE_NOT_ALLOWED` for a forwarded token on a route that does not declare a capability. Existing codes otherwise. No table change.

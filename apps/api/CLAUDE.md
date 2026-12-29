# CLAUDE.md — apps/api

Guidance specific to working inside `apps/api`. Read the root `CLAUDE.md` and `AGENTS.md` first — this file only covers what's non-obvious once you're actually editing files here.

## Route auth wiring is inconsistent by design, not centralized

There is no single auth default a new route inherits. Three patterns coexist in `src/routes/v1/`:

1. **Group-level hook** — `action_routes.ts`, `admin_routes.ts`, `aggregator_routes.ts`, `accounts_routes.ts`, `items_routes.ts` call `fastify.addHook('preHandler', auth_middleware_if_enabled)` (plus an acting-org hook) once, and every route registered under that group gets it for free. The comment above the hooks in `action_routes.ts` has the canonical explanation of *why* the ordering matters — read it before touching hook order anywhere:

   > Fastify runs plugin-level `preHandler` hooks (registration order) before the route-level `preHandler` chain, so installing auth at the plugin scope guarantees `request.user` is set before the acting-org check reads it. Each route also declares its own `auth_middleware_if_enabled` for handler-local readability — `auth_middleware` is idempotent, so the second pass costs nothing.

2. **Per-route `preHandler`** — a route that needs a stricter acting-org check than its group sets its own: `move_custodian.ts` (`POST /items/{item_id}/custodian`) adds `acting_org_preHandler` (required org) on top of the `/items` group's optional one. The `/item/*` group is gone (#1177).

3. **Peer-only guard** — the network `*_local` routes (`network/item/fetch_item.ts`, `count_local`/`fetch_local`) use `peer_instance_guard` instead of user auth; see `.claude/rules/auth-model.md`'s "Inter-instance peer auth" section for the HMAC model itself.

**Rule of thumb:** before adding a route, check whether its group file has an `addHook`. If not, you own setting `preHandler` on every route you add.

**Every route also declares who may call it** in `config.rbac` (`src/plugins/route_access.ts`): `{ access: 'public' | 'peer' | 'signed_in' | 'service' }` or `{ capability: <name> }` for a caller acting for an org, optionally with `owner: true` (the record's owner too) and `narrowed_service: true` (see `.claude/rules/auth-model.md`). The app refuses to start if a route has none or names an unknown capability. The declaration states the rule; the preHandlers above still enforce it, so set both and keep them in agreement. The one caller checked against the declared capability is a forwarded coordinator token (#1052): `auth_middleware` asks OPA (`src/services/authz/opa_decision.ts`) whether its roles hold that capability. Plugin routes (`/api/reference`, CORS preflight) are exempt.

## Two config-cache patterns, don't conflate them

- **In-memory singleton promise** (`network_configs.ts`, `consent_configs.ts`): a module-level `let xPromise: Promise<...> | null = null`, populated on first call, reused after. No TTL, no invalidation path other than process restart.
- **Disk-backed cache with boot-time wipe** (`network_schema_cache.ts`): schemas persist under `tmpdir()/dpg-network-schema-cache` and survive a restart. `app.ts:54-60` wipes and rebuilds it at boot **only when `NETWORK_CONFIG_SOURCE=local`** — in local dev the network is whatever file you point at, so a stale cache from a previously-configured network would otherwise keep being served after you switch. Remote mode keeps the cache (those schemas are expensive to refetch). The rebuild is additionally gated by `SCHEMA_CACHE_WARMUP_ENABLED` (default `true`) — set to `false` to skip the warmup DB query when no Postgres is reachable (used by `spec:dump`). Don't "fix" the local-mode wipe as if it were an accidental cache-bust — it's the thing that makes switching networks locally actually work.

## Item-fetch caching

- **Local reads** (`GET /items`, `GET /items/{item_id}`) are not cached on the server; they answer `cache-control: private, no-cache` with an ETag.
- **Inter-instance read** (`utils/inter_instance_fetch.ts`): TTL comes from `getDomainMinimumCacheTtlSeconds`, driven by network config, not a fixed constant — and **only a complete aggregate (all instances responded) is cached**; a partial result from `buildPagePlan` is never written to cache. If you're debugging "why did my update take a while to show up cross-instance," this is where to look. `utils/item_fetch_cache_invalidate.ts` sweeps it after a write.

## `plugins/auth/` vs `src/middleware/`

Auth plugins (`auth_middleware.ts`, `validate_api_key.ts`, `validate_session.ts`) live at `apps/api/plugins/auth/`, **outside** `src/` — that's an existing structural quirk, not a typo; imports use `@api/plugins/auth/...`. Acting-org and peer guards live under `src/middleware/`. Two acting-org variants exist and are not interchangeable:

- `acting_org.ts` (`acting_org_preHandler`) — required acting-org, used by `admin_routes.ts` / `aggregator_routes.ts`.
- `acting_org_optional.ts` (`acting_org_preHandler_optional`) — acting-org is optional, used only by `action_routes.ts` (a non-admin actor can perform an action without acting on behalf of an org).

## A child session acts on the guardian's account

With `MINOR_SESSIONS_ENABLED`, a minor signed in as themselves resolves to the **guardian's** `request.user` plus `request.subject_scope = { identity_id }` (a `child` row in `user_identities`). Three things to know before touching a route:

- **Deny by default.** A scoped request is refused 403 `SESSION_SCOPE_NOT_ALLOWED` unless the route sets `config.subject_scope_allowed: true`. `src/__tests__/subject_scope_routes.test.ts` pins the exact list; adding a route there means its reads and writes must go through `resolveCaller` / `assertCustody` or `subjectScopeCondition` (`services/authz/subject_scope.ts`) so they see only the child's profiles.
- **Guardian code per write.** `registerRouteAccess` attaches `scoped_write_gate` to every allowlisted route except the two chooser routes, which set `identity_choice_allowed` to skip it; never set that flag elsewhere. In a child session an unsafe request, or a read asking to `reveal`, needs `x-guardian-otp` (428 `GUARDIAN_OTP_REQUIRED` first, 403 `GUARDIAN_OTP_INVALID` on a wrong code). The code is bound to the whole request (`canonicalJson` of params, query and body), so no input that changes what is written may come from outside params, query or body. Headers only as preconditions (`If-Match` on `PATCH /items/{id}` is not hashed).
- **`request.user` is the guardian.** Never treat `request.user.id` as "the person using the app" in a scoped request: the account's name, contact, age and flags are the guardian's. `/auth/me` and `GET /users/{id}` leave those out for a child session.

The full model, the chooser and the rollout rule are in `.claude/rules/auth-model.md`.

## Notifications are events on notification-service `/v1/notify`

Every notification the API sends is one **event** posted to
notification-service's `POST /v1/notify` through `@dpg/notification`'s
`NotificationClient.send` (`src/utils/notificationClient.ts` builds it once per
process). An event carries `event_type`, the recipient's network `domain` (or
none), the contact point in `to`, plain-text `variables`, a `priority` and
usually an `idempotency_key`. Event names come from `@dpg/notification`'s
`events.ts`, the one module both the senders and the catalogue generator read.

Signals renders no copy. Subjects, HTML, shells, brand colours, sender identity
and channel choice are notification-service config: an NS policy for
(domain, event) names the templates, and copy is edited in notification-service
through its admin API. The starting catalogues are generated by hand with
`tools/ns-catalogue/` (from a frozen snapshot of the pre-cutover copy in
`tools/ns-catalogue/src/legacy/`) and committed to bluedots-schemas as
`ns-catalogue.json`. See `docs/operations/email-copy-overrides.md`.

The client needs `NOTIFICATION_SERVICE_ENDPOINT` plus the Keycloak service
client (`KEYCLOAK_API_CLIENT_ID` / `KEYCLOAK_API_CLIENT_SECRET`, with
`KEYCLOAK_REALM` and the Keycloak base URL): it sends
`Authorization: Bearer <token>` from a `client_credentials` token, cached until
30 s before expiry and refreshed once on a 401. Without the endpoint or the
secret, `getNotificationClient()` returns `undefined` and best-effort senders
skip. The senders:

- **Action, retire and item-lifecycle notices** send `action.<actionType>.<shape>`, `action.cancelled_by_retire`,
  `item.created|created_draft|updated|paused|retired` and
  `item.onboarded_by_aggregator`, each with the recipient's item `domain`,
  `variables` (`name`/`ctaUrl`/`teamName`, or the aggregator fields) and an
  `idempotency_key`. The NS policy for (domain, event) picks the copy, so the
  connect/apply and profile/offer choices live there, generated by
  `tools/ns-catalogue/`. `build_notifications.ts` turns a `NotificationEvent`
  into `NotificationPlan`s → `dispatcher.ts` (injected `DispatcherDeps` —
  `send`, `resolveEmail`, `resolveCounterpartyName`, `teamName`) sends one
  event per plan; `notify_retire.ts` and `notify_item_lifecycle.ts` do the
  same for their events. `send_event.ts`'s `sendBestEffort` logs a refusal as
  `ns_rejected` and a transport failure as `ns_unreachable`, and never throws.
- **Support** (`POST /api/v1/support`, authenticated) sends one
  `support.request` event straight from the route handler
  (`routes/v1/support/submit_support.ts`, no `dispatcher.ts` in between):
  the first `SUPPORT_EMAIL` address is `to`, the rest plus `SUPPORT_CC_EMAIL`
  go in `cc` (de-duplicated, at most 10), `reply_to` is the submitter's email
  (omitted when the submitter gave none),
  attachments ride beside the `variables` (never in them), and the
  `idempotency_key` is the per-submission reference
  (`src/support/build_support_email.ts`'s `generateSupportReference`). It
  returns `503 SUPPORT_NOT_CONFIGURED` when `SUPPORT_EMAIL` or the NS client is
  unset, `502 SUPPORT_SEND_FAILED` on a refusal or transport failure (the
  send is critical), `429 SUPPORT_RATE_LIMITED` past 5 submissions per user
  per hour (the counter **fails open** — a Redis outage must not silence a
  complaint), and one of `ATTACHMENT_COUNT_EXCEEDED` / `ATTACHMENT_TOO_LARGE` /
  `ATTACHMENT_TYPE_NOT_ALLOWED` (400) from `src/support/attachments.ts` (#551).
  Two things there are easy to trip over: the route sets its **own**
  `bodyLimit`, derived from `SUPPORT_ATTACHMENT_MAX_TOTAL_BYTES` rather than
  hardcoded (base64 inflates by 4/3, so a fixed limit would turn a raised cap
  into a silent 413) — every other route keeps Fastify's 1 MB default; and the
  MIME allowlist is a **code constant**, not env, deliberately.
  `GET /api/v1/support/config` serves `{enabled, maxTotalBytes, maxFiles,
  allowedTypes}` so the UI validates against the server's numbers instead of
  its own copy; its `enabled` mirrors the submit route's 503 condition exactly,
  and the two must be changed together.
- **Guardian OTP** (`services/guardian_otp.ts`) sends `guardian.otp.<kind>`
  (or `guardian.otp.generic`) with the code only in `variables.message`,
  priority `urgent` and no idempotency key; NS's `first_available` policy
  picks email or the SMS `login_otp` template from the contact point. A
  refusal or transport failure raises `NO_OTP_PROVIDER` (503). Generation and
  verification stay in Signals.
- **Handover at 18** (`notifications/notify_handover.ts`) sends one
  `guardian.profiles_handed_over` event to the guardian's email and verified
  phone with `childName`, `profileCount` and `teamName`, keyed per child row.
  Best effort: a refusal or transport failure is logged, never raised.
- **Who gets an action event** (`resolveProfileContacts` in `resolve_owner.ts`,
  #1249): the people named on the recipient's profile, once each, instead of
  its owner. The owner is told when nobody is named, and also when no named
  person has an email, because action events have no SMS copy yet. A minor's or
  retired profile has no named recipients. `notify_retire.ts` applies the same
  rule. A named person's phone needs no verification here, and their
  idempotency key ends in their contact id.
- **Named contact added** (`notifications/notify_contact_added.ts`, #1208) sends
  one `profile.contact_added` event per new `profile_contact` link to the linked
  contact's own phone and email (what the person signs in with), with `roleName`, `ctaUrl` and `teamName`, keyed per
  link. Sent after the item create or edit commits (`POST /items`,
  `PATCH /items/{id}`, `/admin/participant`); none for a profile with a
  `subject_birth_year` or a retired one. Best effort. Before it is sent, a named
  contact with no account gets one (`services/items/named_contact_accounts.ts`,
  #1240): the local account on that contact (`onboarded_via = 'named_contact'`,
  created by the profile owner, owner org = the profile's custodian), then the
  Keycloak identity. No consent is recorded, so the person accepts the terms at
  first sign-in, as a bulk-uploaded person does. If Keycloak refuses, the local
  account is deleted again and the link stays; the profile write never fails.
- **Welcome** (`notifications/welcome.ts`) sends one `user.welcome` event with
  every contact point the user has; NS's policy fans it out to the welcome
  email and the WhatsApp welcome. Its key is per user.

## Users routes: `/users`, plus the deprecated `/accounts` name

`POST /users`, `POST /users/search`, `GET /users/{user_id}` and `PATCH /users/{user_id}` (#1175) are the account resource. The same route plugins also serve `/accounts` with `legacy: true` (`accounts/_route_variant.ts`): same handlers, the older operation ids and response shapes, plus `Deprecation` and `Sunset` headers, until the aggregator portal and e2e move. `GET /users/{user_id}` returns the declared `domains`; the owner declares one with `PATCH /users/{user_id}` `{ domains: [d] }` (added, never removed; served domains only; an org caller is refused), which also tags the default aggregator (`services/accounts/declare_domain.ts`). `GET`/`POST /user/domains` stay, deprecated, for older UI builds.

## Action routes: `/actions`, plus the `/action/perform` alias

`POST /actions` with an object answers `201` with the action or a problem, and with an array answers `200` with a result per entry. Status changes are `PATCH /actions/{action_id}` (one, optional `If-Match: "<version>"`) and `PATCH /actions` (array; entries `{action_id, status, remarks?, version?}`), in `patch_actions.ts` (#1178). The older `POST /actions/{action_id}/status` and `POST /actions/status-changes` (field `action_status`) stay, deprecated, until older Signals UI builds are gone; both pairs run the same handlers in `change_action_status.ts` with a different `entryShape`. Writes share `services/actions/perform_actions.ts` and `services/actions/change_action_status.ts`. There is no `acting_as_user_id`: an org acts as the owner of a profile in its custody (`_action_access.ts`). The services keep their original error codes and `_action_problem.ts` maps them to the standard codes and statuses.

`POST /action/perform` (`perform_action.ts`) is a deprecated alias kept for the voice bot (#1060 decision 11). It takes a **single action object** (voice tools can only send an object), still accepts `acting_as_user_id`, answers the old `{results, summary}` envelope, and sends `Deprecation` and `Sunset` (`utils/deprecation.ts`). Every other old `/item/*` and `/action/*` route was removed in #1105, except `POST /action/export`, now deprecated in favour of `POST /actions/export` (#1178); the custodian move became `POST /items/{item_id}/custodian` (#1177).

A person named on a profile (#1208, `services/authz/named_contact.ts`) acts on it as its owner does, through `assertCustody` and the owner action scope: they read, edit, pause, retire and export it (and delete it while a draft), and start and answer the actions on it, recorded as themselves (`created_by`; the action stays the owner's). The per-action consent row stays on the owner's record with the named contact as its actor; they never give or withdraw the owner's account or profile consent. Profiles with a `subject_birth_year`, retired profiles and child sessions never reach a profile this way.

Reads are `GET /actions` and `GET /actions/{action_id}`. They build the row view (names, facets, `q`, distance, column fields) through `services/actions/action_view.ts`, and the contact reveal through `action_contact.ts`. An org reads the actions on the profiles in its custody (`action_scope.ts`), never through a minor's profile, and sees private names masked. The list pages by a keyset cursor (`action_cursor.ts`): every sort ends on `updated_at` then `action_id`, and `distance`, facets and `q` are applied in memory, cursor included. `reveal=contact` refuses with 500 when the audit row cannot be written.

## Test file placement

Colocated `__tests__/` per directory is the norm (17+ such folders) — a test for `foo.ts` lives at `__tests__/foo.test.ts` next to it. `src/__tests__/` (top-level, 3 files) is the exception, reserved for tests that cut across multiple directories (e.g. `consent_config_serving.integration.test.ts`) rather than exercising one module. If your test exercises a single file/module, colocate it; only use the top-level folder when it genuinely doesn't belong to one directory.

Unit tests may not open a network connection: `vitest.unit.setup.ts` refuses every one (a server the test starts itself excepted) and fails the test, naming the host and port. Mock the client instead. The shared Redis client (`db/secondary/redis`) is replaced there by one that connects only when a command is sent, so importing it is free but sending a command fails the test.

`*.integration.test.ts` requires Postgres + Redis running (`docker compose up -d db redis` from repo root) and is excluded from the default `pnpm --filter api test` run — see root `CLAUDE.md`'s "Commands not covered in AGENTS.md" for the exact invocations.

## Metrics subsystem

`src/services/metrics/` is dense enough to have its own doc — see `src/services/metrics/README.md` before changing anything there.

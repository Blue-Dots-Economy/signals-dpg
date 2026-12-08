# CLAUDE.md

> 📚 The full public documentation site has moved to its own repo: [Blue-Dots-Economy/bluedots-docs](https://github.com/Blue-Dots-Economy/bluedots-docs) (live at https://blue-dots-economy.github.io/bluedots-docs/). Edit docs content there, not here.

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Companion docs

`AGENTS.md` is the canonical guide for working in this repo (commands, naming, route patterns, error handling). Read it before making changes. This file only adds Claude-specific context and the architectural "big picture" that requires reading several files to see.

Other load-bearing docs:

- `README.md` — quick start, useful commands
- `SETUP.md` — full local walkthrough (Signals API + UI + optional aggregator-dpg integration); single root `.env`
- `docs/operations/integrating-dpgs.md` — the two-header service-auth model used by aggregator-dpg / voice-dpg
- `docs/operations/migrations.md`, `docs/operations/secrets.md`
- `docs/operations/digilocker-integration.md` — what the DigiLocker wallet import does (pre-fills a profile form; not a login, not verification), the external "agent" service it depends on, and its current security caveats
- `docs/operations/partner-sso.md` — partner-portal SSO (NCS): `/api/v1/auth/sso/login` verifies the partner link, then the Signals API acts as the `signals-sso` OIDC identity provider Keycloak brokers to (`/api/v1/auth/sso/oidc/*`); config, Keycloak init script, failure codes
- `docs/operations/email-copy-overrides.md` — how every email the API sends gets its copy from an overridable messages file (`EMAIL_MESSAGES_PATH`, plus per-network/brand layering); the single-sender pipeline lives at `apps/api/src/notifications/email/` (see `apps/api/CLAUDE.md`)
- `docs/superpowers/plans/2026-07-31-replace-better-auth-with-keycloak.md` — the Keycloak IAM migration. **Point-in-time:** that plan describes the dormant-behind-`AUTH_PROVIDER=betterauth` rollout; #517 has since removed better-auth entirely and `keycloak` is the only provider

**Historical design docs.** `docs/superpowers/plans/` and `docs/superpowers/specs/` hold dated, per-feature plan/spec pairs (consent v1, metrics redesign, PII encryption, self-signup gating, etc.) — the "why" behind a subsystem when the current code doesn't make it obvious. `docs/design/*.md` covers UI-specific design (localization, network theming, bulk actions, map enhancements). Treat all of these as **point-in-time records, not living documentation** — a plan from three months ago may describe an approach the code has since moved past; when a plan and the code disagree, the code wins.

**Component rules (`.claude/rules/`).** Topical, cross-cutting instructions that only need to be in context when you're actually touching the relevant files — each loads automatically the moment Claude reads a file matching its `paths` frontmatter, not at every session start:

- `.claude/rules/auth-model.md` — apikey/session auth, admin acting-org, self-signup/login channels, inter-instance peer auth. Triggers on `apps/api/plugins/auth/**`, `apps/api/src/middleware/**`, `packages/auth/**`, admin/auth routes.
- `.claude/rules/consent-v1.md` — the consent ledger model, version/copy invariants, discoverability gating. Triggers on consent routes/services/schemas.
- `.claude/rules/network-fetch.md` — instance-local vs inter-instance item reads, when to use which. Triggers on item/network routes and the inter-instance fetch utils.
- `.claude/rules/database-conventions.md` — migration editing rule, partition pruning, `user.tags`, PII location jitter. Triggers on routes/services/utils, `packages/database`, `apps/api/db`.
- `.claude/rules/env-vars.md` — the two-places-must-change-together rule for new env vars. Triggers on `packages/config/src/secrets.ts` and `turbo.json`.
- `.claude/rules/typescript-style.md` — language baseline: no `any`, no `as` casts (validate with Zod), `===`, string-literal unions over `enum`, discriminated unions over optional-field piles, `Promise.all` for independent calls, named exports, `@dpg/*` imports. Triggers on any `.ts`/`.tsx`.
- `.claude/rules/react-ui.md` — React baseline for the Vite UI: component size, stable list keys, no state mutation, functional setters, derive-don't-mirror, minimal effects with cleanup, TanStack Query instead of fetching in `useEffect`, and the reminder that the UI is never the control. Triggers on `apps/ui/src/**/*.tsx` and `apps/ui/src/hooks/**`.

One rule has no `paths` and loads in every session: `.claude/rules/pull-requests.md` — one PR per block (api, ui, infra/config), with package and doc changes in the PR of the block they belong to, linked as a GitHub stack with `gh stack`; a combined PR only for a small change and only with the user's explicit approval; CI started by hand on stacked PRs.

**Nested docs.** Auto-loaded when working inside their subtree — read the relevant one before making changes there: `apps/api/CLAUDE.md` (route auth wiring, config-cache patterns, notifications/support), `apps/api/src/services/metrics/README.md` (the recompute directionality model), `apps/ui/CLAUDE.md` (runtime-env config, theming/i18n, data fetching), `apps/ui/src/engine/README.md` (schema ref resolution), `packages/auth/CLAUDE.md` (**no longer auth** — PII crypto only, since #517), `packages/config/CLAUDE.md` (network/consent config loading), `packages/database/src/utils/README.md` (partition management vs query pruning).

## Coding principles

Behavioural guidelines to reduce common LLM coding mistakes (from [andrej-karpathy-skills](https://github.com/multica-ai/andrej-karpathy-skills)). They bias toward caution over speed; for trivial tasks, use judgment.

### 1. Think before coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:

- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them — don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### 2. Simplicity first

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

### 3. Surgical changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:

- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it — don't delete it.

When your changes create orphans:

- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: every changed line should trace directly to the user's request.

### 4. Goal-driven execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:

- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:

```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

## Core mental model

DPG is a **network-aware** backend. The vocabulary matters and is used consistently in code:

- **network** — the shared contract (e.g. `yellow_dot`, `blue_dot`). Defined by a `network.json` schema.
- **domain** — a role inside a network (e.g. `student`). An instance serves one or more domains via `SERVED_DOMAINS`.
- **instance** — one deployment of the API serving its configured domains.
- **item** — a versioned schema-typed record. `item_type` is a schema identifier like `profile_1.0`, never freeform.
- **action** — an interaction between items. **event** — the structured result.

`item_instance_url` and `item_schema_url` are generated by the backend during item creation; do not let clients set them.

## Lifecycle, U18 gating & reference data (load-bearing behaviours)

Enforced in code and easy to miss from the schema alone:

- **Lifecycle & retire.** Items move `draft → live → paused → retired` via `POST /api/v1/item/lifecycle`. **Retire is terminal and destructive** (#347): it scrubs PII from `item_state`, clears the encrypted private blob, and wipes `item_locations` (`services/items/retire_pii.ts`); cancels every still-open connection on either side (`retire_connections.ts`); de-indexes the item from search (publishes a `delete` item-event); and **notifies the now-cancelled counterparties** (`notifications/notify_retire.ts`). Pause/unpause/retire all sweep the item-fetch caches — as does accepting profile consent (a `draft → live` promotion, #464, self *and* U18 guardian) — so a freshly-live/-retired item reflects immediately rather than after the cache TTL. **Every lifecycle transition also publishes an item event** (#557), not just retire: `item_search` is maintained by signals-search off those events and every read path there is live-only, so an unpublished `draft → live` leaves the profile invisible in each ranked feed and map viewport while `items` says live. Retire publishes `delete`; everything else publishes `upsert`. Any new path that changes `lifecycle_status` must publish too, **after** its transaction commits — see `.claude/rules/consent-v1.md`. **Which gates a profile must clear to reach `live` is per-domain config (#344):** `go_live_required` in `network.json` (`schema_required`, `consent_required` and/or `owner_required`; default `schema_required`). A `guardian_consent_required` domain must keep `consent_required` — config that dropped it would silently disable the U18 age control, so it is rejected at load. **Profile limits are per-domain config (#927):** `profile_limits: { live, total }` in `network.json`. `total` (live + draft + paused) is a create-time 409 `PROFILE_LIMIT_REACHED`; `live` is the `live_limit` go-live gate, added automatically by `resolveGoLiveGates` and taking the same advisory lock as the create check, so a profile that would go live when the limit is full stays `draft` and the 2xx carries a `message`, and unpause returns 409 instead (it never turns a paused profile into a draft). A domain without it has no live limit and `MAX_PROFILES_PER_USER` as total. **Retiring frees a profile-cap slot (#737):** `assertProfileLimit` counts live/draft/paused only (`!= 'retired'`, a denylist so a lifecycle state added later still consumes a slot). This is safe only because retire is terminal — if it ever becomes reversible, revisit the exclusion with it. The single-domain lock's own `NOT EXISTS items` guard deliberately has **no** lifecycle filter: it protects the write-once per-account `user.onboarded_by_org_id`, which retire does not reset.
- **U18 action gating (#395/#393).** A minor's action is blocked on any **external / on-behalf (aggregator) channel** — minors act **in-app only** — fail-closed in `services/guardian_action_gate.ts` (`channel: 'external' → MINOR_ACTION_CHANNEL_BLOCKED`); the **API gate is the control, not the UI**. A minor's *bulk* action is gated by **one batch guardian OTP** for the whole selection (scope = sha256 of the sorted action tuples), and the batch pre-pass is skipped on external channels so the external block still applies. `MINOR_BULK_ACTIONS_ENABLED=false` (#917, ALIMCO, which has no SMS template for a batch OTP) turns that batch off for a minor whose guardian is on a phone (an email guardian keeps it): more than one guardian-gated row is refused with `MINOR_BULK_ACTION_BLOCKED` before any OTP is sent, and the UI reads the flag from `/auth/config` and the guardian channel from `/consent/u18/status` to show a one-at-a-time note instead of sending. The go-live consent gate itself lives in `.claude/rules/consent-v1.md`.
- **Discover / markers (search BFF).** `POST /api/v1/network/item/discover` is the ranked/searchable/filterable list feed (signals-search-backed; **falls back to a native distance/recency path when signals-search is down** — `q` + facets + radius still apply, only relevance *ranking* is lost). `/markers` serves the map viewport. When `item_search` has no rows for the network+domain (no signals-search worker in the environment), the bbox filter falls back to `items.item_locations` automatically and self-heals once the worker indexes its first row. Both restrict `q`/facet matching to **declared, non-private** `item_state` fields server-side (a private/undeclared field is dropped, never enumerable). **`meta.anchor_applied` reports whether the anchor survived (#729).** signals-search can *reject* an `anchor_item_id` — a profile with only private fields has nothing matchable to compare against — and the retry then drops it, which per §4 also stops `q` from filtering. `false` therefore means "this page is unfiltered", and a caller that subtracts a filtered map count from this total will invent a large bogus "not on the map" figure. The native fallback path reports `false` too (it has no anchor concept), even though `q` *does* still narrow there — `source` alone cannot tell the two apart, which is why the field exists.
- **`/api/v1/admin/participant` — two caller-visible contracts.** Reads return a participant's items **newest-first** (`ORDER BY created_at DESC, item_id DESC`, #727) on all three participant item read paths. Callers read the list head-first — the voice bot renders it into a length-capped prompt and keeps only the first N characters — so the profile just created must be the one that survives truncation. And the write accepts optional caller-supplied **`item_locations`** (#506): a partner form that already resolved an address to a point sends that point instead of having this instance re-geocode the address text. Omitted means geocode-from-text, exactly as before. A private home location is still fuzzed 100–250 m before storage whichever route the coordinate arrived by. The integrator-facing contract is in `docs/operations/integrating-dpgs.md`.
- **My Actions list (`GET /api/v1/action/fetch`) — one list, opt-in extras.** The page shows sent and received together (`ownership_role=all`) and pages by `limit`/`offset`. Filters: `item_ids[]` (several of the caller's profiles; every id must be theirs, else 403), `action_status[]`, `action_type[]`, domain-qualified `facets[{domain, field, values}]`, and `q`. **`q` matches only UNMASKED names** — a public name, or a private one revealed on that row; a masked `A***` never matches, so search can't probe hidden names (`matchesActionSearch` / `visible_name.ts`). Extra response parts are opt-in via `include`: `counts` (saved-view totals, one grouped query) and `column_fields`, which puts the counterparty's values for the interaction's **`column_fields`** on each row as `counterparty.column_fields` (`network.json` interaction key: `{ from: [...], to: [...] }` — fields of each side shown to the other) filtered server-side to declared, non-private fields, so it carries no personal data at any status. `POST /api/v1/action/export` takes the same filters, so "what I see" and "what I export" are the same rows. It returns an **Excel workbook only** (`format: "xlsx"`; CSV was dropped): one sheet per counterparty type, headings are the schema `title`s the UI shows (a humanised key when there is none — never snake_case/camelCase), cells are typed (text stays text so a phone keeps its leading zero and `=…` is never a formula; dates are real dates in `EXPORT_TIMEZONE`, the zone named in the heading). Built by `services/action_export/xlsx.ts` on `write-excel-file`. The aggregator dashboard export (`/aggregator/export`) is separate and still CSV.
- **Country restriction (#785).** `GEOCODING_COUNTRY` (ISO alpha-2, e.g. `IN`) restricts both geocoders and both search providers. Google gets `components=country:` and Places gets `includedRegionCodes`. Photon gets `countrycode` (#788), and every Photon feature is re-checked on `properties.countrycode`, because older Photon servers ignore the param. The UI reads it from runtime `VITE_GEO_COUNTRY`. A result that is foreign, or only resolves to the country or the state (Google `types`, Photon `properties.type`), counts as not found, so no vague pin is stored. The geocode cache key carries the provider and the country (`geo:place:v3:<provider>:<COUNTRY>:…`); `GEO_CACHE_TTL_SECONDS` / `GEO_CACHE_NEGATIVE_TTL_SECONDS` set to `0` turn that kind of caching off. One provider setting picks the map, place search, attribution and directions link together: `VITE_MAP_PROVIDER` in the UI (`getActiveProvider()`; one folder per provider, `components/map/providers/<name>/index.tsx`), `MAP_PROVIDER` for the server geocoder (`leaflet` → Photon, `google-maps` → Google, `mappls` → Mappls; one file per geocoder in `services/geocoding/geocoders/`, listed in its `index.ts`, with its own startup settings check). An unknown value, or a provider without its key, gives no map and no suggestions rather than another provider's; the API refuses to start on `google-maps`/`mappls` without `MAP_PROVIDER_API_KEY`. Mappls is India only and uses two keys: the web app key in the browser (map SDK, and the official search plugin for suggestions, which carry an eLoc but no coordinates) and the cloud app key on the server. Mappls gives coordinates only to the cloud key, so the point of a picked suggestion comes from `GET /api/v1/geo/place` (signed-in users, per-user limit `GEO_PLACE_USER_PER_MINUTE`, optional daily cap `GEO_PLACE_DAILY_CAP`, timeout `GEO_PLACE_TIMEOUT_MS`). A Mappls answer without coordinates is a configuration error (`config_error`, not cached, logged as an error), never a not-found. Item-creation geocoding has its own daily budget, `GEO_CREATE_DAILY_CAP` (unset = no cap). **Caller-supplied** coordinates (`item_locations`, on create, update and `/admin/participant`) are checked against a GeoJSON boundary mounted at `GEOCODING_BOUNDARY_PATH` (`services/geocoding/country_boundary.ts`, 15 km border tolerance, because Natural Earth 1:10m puts real border towns like Petrapole several km outside its line). A point outside fails the write with `400 LOCATION_OUTSIDE_COUNTRY` (#789). Geocoded points and echoed-back coordinates are not checked. The check fails **open**: no country, no path, or an unreadable file disables it and warns at boot.
- **`x-reference-source` schema marker (#433).** A `network.json` field may carry `x-reference-source` (a bare `"colleges"` string, or `{ source, subtitle }`) to render a searchable autocomplete backed by an **external reference dataset** (`/reference/<id>.json`) instead of an inline enum — keeps large option lists out of the schema. The UI resolves the dataset via `VITE_COLLEGE_DATASET` / `VITE_REFERENCE_BASE_URL`; the stored value stays a plain string, so existing free-text values keep working. The marker is stripped before schema validation (client and server), so item validation is unaffected.
- **`x-uri` schema marker (#565).** A `network.json` item-schema field may carry `"x-uri": true` to declare that it holds a URL. Any number of fields per schema may be flagged. Two effects: (1) the profile/item cards render the value as a **clickable link** (`target="_blank" rel="noopener noreferrer"`) rather than plain text — an inline link in the field row, *not* an action button; (2) the shared `URL_PATTERN` from `packages/schemas/src/uri_fields.ts` is injected as a JSON Schema `pattern` on both the client (`schema-form.tsx`, before ajv) and the server (`validateAgainstJsonSchema`), so `companyabc` is rejected on the form *and* on the API. The scheme is optional (`example.com` is accepted and stored as typed; the card prefixes `https://` when building the href) and the empty string is allowed — use `minLength: 1` for a required link field. Also valid on an array-of-strings property, where the pattern lands on `items` and each entry renders as its own link. Masked values (`https://***`) and non-`http(s)` schemes are never linked. `pattern` is used rather than `format: "uri"` because the API's ajv registers no `ajv-formats` (so `format` is ignored on writes) and ajv's `uri` format rejects the scheme-less input users actually type. **Caution:** flagging a field that already holds non-URL data in live items will make **every** subsequent update to those items fail with `INVALID_ITEM_STATE`, not just an update that touches the flagged field — `computeItemStateUpdate` merges the submitted delta onto the full prior state and validates the whole thing (`apps/api/src/services/item_service.ts`). Audit the data before flagging a live field. The marker is stripped client-side before RJSF's ajv runs; server-side it is left in the schema and simply ignored, because that ajv runs with `strict: false`. Item validation is unaffected either way — but unlike `x-reference-source` above, the two sides are not symmetric here. **Known limits** (the form and the API share `applyUriPatterns`, so these apply to both): the transform walks `properties` and `items` but not `$defs`/`definitions`, so a field marked through a `$ref` gets no `pattern` and its validation silently does nothing — mark the concrete property, not a shared def. And the friendly error message is matched on top-level property names, so a marked field nested inside an object still validates but surfaces ajv's raw `must match pattern …` text. Server-side enforcement also does not apply to a field named in the schema's `required` array: `validateAgainstJsonSchema` omits those keys from the payload before validating (`ignoredKeys: required` at both `item_service.ts` call sites), so a required link field is validated on the form only — prefer marking optional fields until that omission is fixed.
- **Phone fields.** Every phone is stored and sent as `+<country code><number>`, and every phone `pattern` in `network.json` is `^\+[1-9][0-9]{9,14}$`; the country rules come from `PHONE_COUNTRIES` (`packages/schemas/src/phone_rules.ts`). The written convention is `schemas/phone-convention.md` in Blue-Dots-Economy/bluedots-schemas.
- **`x-error-message` schema marker.** AJV's message for a failed `pattern` is the raw regex, which is meaningless to a user — and the regex lives in `network.json`, so a lookup table of known patterns in the UI would be wrong the moment a network adds an unfamiliar field. Any field may therefore carry `"x-error-message": "Enter a 10-digit mobile number, no spaces."` and the profile form shows that instead. Resolution order (`apps/ui/src/components/forms/field-error-message.ts`): the authored `x-error-message`, else the built-in URL copy for an `x-uri` field, else a generic naming the field ("Please enter a valid Mobile."). A raw regex is never shown, so a network that declares a bare `pattern` and no copy still reads sensibly. The marker is stripped before schema validation, so item validation is unaffected. Note the copy is applied on **both** error paths in `schema-form.tsx` — the pre-submit `extraErrors` path bypasses RJSF's `transformErrors` entirely, so each needs it.
- **`x-show-if` + `if/then` — conditional fields.** `x-show-if: { category: ["licensed"] }` only controls *visibility* (form hides and clears the field; the card resolver `resolveCardFields` also drops it when the item's own data doesn't satisfy the rule, so a conditional `default_fields` entry never renders a `—` row and a value left over from before the controlling field changed stays off the card — the API merges edits onto stored state, so it is not deleted). To make a conditional field *required*, add an `allOf: [{ if: { properties: { category: { const: "licensed" } }, required: ["category"] }, then: { required: [...] } }]` to the item schema. `validateAgainstJsonSchema` keeps the `ignoredKeys` (top-level `required`, which drafts may omit) in the payload and only relaxes their own top-level property schemas, so the `if` can still read them; Ajv's `if` summary error ("must match \"then\" schema") is skipped server-side and filtered in `schema-form.tsx`, leaving one `required` error per missing field. Put `minLength: 1` in the `then` for a string that must be non-empty.

## Workspace layout

pnpm + Turborepo monorepo. Workspace alias is `@dpg/*` → `packages/*/src` (note: package directory names like `auth`/`database`/`schemas` are imported as `@dpg/auth` etc.; some test configs alias additionally to plain workspace names — see `apps/api/vitest.config.ts`).

- `apps/api` — Fastify + Zod (`fastify-type-provider-zod`) + Drizzle ORM + Keycloak (OIDC) + Redis. Entry: `src/server.ts`.
- `apps/ui` — React 19 + Vite, schema-driven (renders forms/cards from network + item schemas).
- `packages/config` — Zod env schemas (`secrets.ts`), allowed-origins lists, network-config loader, consent-config loader. **All env vars must be added here**, not parsed ad-hoc.
- `packages/database` — Drizzle setup, partition-aware query helpers.
- `packages/schemas` — shared Zod schemas (API request bodies, admin, consent, consent-config, schema registry).
- `packages/auth`, `packages/notification`, `packages/match_score` — service clients / config.

## Commands not covered in AGENTS.md

```bash
# Unit tests (API) — vitest, excludes *.integration.test.ts
pnpm --filter api test
pnpm --filter api test:watch

# Integration tests — opt-in, requires running db + redis
docker compose up -d db redis
pnpm --filter api test:integration

# Run one test file
pnpm --filter api exec vitest run src/path/to/file.test.ts

# Typecheck everything (api tsc + ui tsc, run sequentially)
pnpm typecheck

# Generate the deploy schema bundle (apps/api/db/postgres/schema.sql) + verify it matches checked-in copy
pnpm schema:bundle
pnpm schema:bundle:check
```

Root scripts wrap turbo via `scripts/turbo-with-root-env.mjs`. That wrapper exists so the root `.env` flows through to filtered packages — running `turbo run dev --filter=api` directly will miss env vars. Use the `pnpm dev:api` / `pnpm build:api` aliases unless you know why you're bypassing them.

`docker compose up -d db redis` brings up just Postgres + Redis. To containerize the API itself against those services: `DOCKER_NETWORK=dpg_internal pnpm docker:api`.

Node `>=24` and `pnpm@11.1.2` are pinned via `engines` / `packageManager`.

## UI Data Caching (React Query)

One QueryClient (`apps/ui/src/lib/query-client.ts`), one key factory
(`apps/ui/src/lib/query-keys.ts`). staleTime tiers: config-like data 5 min
(invalidate on change), browse feeds ~90s (+ `cache_ttl_seconds`), own data 60s
(+ invalidate-on-write), actions via `refetchInterval`. Geocoding uses dedicated
caches (Redis server-side, in-memory session client-side), not React Query.
Never rely on `refetchOnWindowFocus` for freshness.

**Deferred — instance-URL cache-busting (caching-spec §8):** when a
`selectedApiUrl` / instance switcher is added to the UI, switching it must bust
the React Query caches (browse/my-items/markers) and the client schema cache
(`clearSchemaCache`), because `createApiClient` captures `baseURL` at
construction. The `resolvedNetwork(networkId, apiBaseUrl)` key already carries
the API base URL. There is no switcher today, so no busting is wired yet.

**Active profile id in `browseItems` (caching-spec §8):** the selected
own-profile item id now anchors the discover list — it's forwarded to
signals-search as `anchor_item_id` and carried in the `browseItems` key in
discover mode, so switching profiles re-ranks and refetches (#394). It remains
**deferred for `markers`**: the map never calls discover, so relevance-ranked
map pins (P-follow-5) are still pending. See code comments at
`queryKeys.browseItems` and `queryKeys.markers`.

## Conventions worth highlighting

- **Files are snake_case.** Route handler exports are snake_case (`create_item`), internal handler functions are camelCase (`createItemHandler`). Zod schemas are PascalCase. DB columns are snake_case.
- **Routes never throw** — return `reply.code(N).send({ error, message })` with a machine-readable `error` code. Log with `request.log.error({ err, context }, 'message')`. Handle PG `23505` (unique) and `23503` (FK) explicitly.
- **ESM only**, strict TS, no `any`. Use `import type` for type-only imports.
- **No `console.log` in library packages** — go through `request.log` in app code.
- **No `// TODO` comments** — open an issue instead.
- **Comments say what the code cannot** — keep reasons, constraints and security notes; no history, essays or restating. Full rules: `AGENTS.md` → Code Comments.

## CI and releases

Six workflows, and the split between them is load-bearing: **`ci.yaml` checks, `build-images.yaml` publishes, and the two are connected by a gate rather than by `needs:`.**

- **`ci.yaml`** — `pull_request` into `develop`/`main`/`feature`/`release/**`, and `push` to `develop`/`main`/`release/**`. `release/**` is there because hotfix PRs target the release branch and hotfix tags are CI-gated on its commits. Dependency caching is off (`package-manager-cache: false`), so every job installs fresh. Jobs: `typecheck-api`, `typecheck-ui`, `test`, `sonar`, `dep-cruise`, `schema-parity`, `spec-drift`. Note there is **no `feature` push trigger** (#756) and **no tag trigger** — both existed only to drive a publish job that no longer lives here. `main` is in the list because the org's SonarCloud plan analyses the main branch only, so without it the dashboard reports `"main" branch has not been analyzed yet` however many PRs land.
- **`build-images.yaml`** — publishes the `api` and `ui` images to GHCR on a **release tag** (`v*.*.*`, `20*-s*-rc*`) or a manual run. Release (`YYYYMM-sN`) and hotfix (`YYYYMM-sN.M`) tags have no push trigger; they publish because `create-release.yml` dispatches this workflow. No branch push publishes (#756): the `:main` / `:develop` tags it used to produce were mutable and nothing consumed them, since deployments pin a release tag or an immutable `sha-` tag in `bluedots-automation`'s `global-images.yaml`.
- **`create-release.yml`** — the front door for cutting a release. Dispatch it with a tag name; `base` applies only to `v*.*.*` and extra tags, and `docs_only` re-publishes an existing tag's notes to the docs PR. It checks CI, creates the tag and the GitHub release with notes taken from the release PR sections (curated, not PR titles) in one API call, then dispatches the image build. `dry_run` previews the notes without creating anything.
- **`sync-release-branch.yml`** — on a push to `release/**`, opens carry-back PRs into `develop` and `feature`. PRs opened by `GITHUB_TOKEN` start no CI: close and reopen them, then merge with a merge commit.
- **`openapi-sync.yml`** (pushes `openapi.json` to `bluedots-docs`) and **`security.yml`** (thin caller into `bluedots-automation`'s reusable scan) are unrelated to the release path.
- **gitleaks git-history secret scan is on** in `security.yml` (#777) and fails closed; it complements native GitHub secret scanning, which misses custom high-entropy secrets such as Keycloak client secrets.
- **`.github/dependabot.yml` has a 7-day cooldown** (`cooldown.default-days: 7`) on all three ecosystems — npm, github-actions, docker (#796). It delays version updates only; security updates still arrive immediately.

**The CI gate (#765).** Publishing used to be gated by `needs: [typecheck-api, typecheck-ui, test, schema-parity]` on a `publish-images` job inside `ci.yaml`. #756 moved publishing into its own workflow, and `needs:` cannot reach across workflows, so the dependency is now a lookup: both `build-images.yaml`'s `verify-ci` job and `create-release.yml` query `ci.yaml` runs for the commit and refuse unless one concluded `success`. Three things about it are deliberate and easy to undo by accident:

- It reads **workflow runs**, not check runs — this repo exposes one check per job, so there is no single check named `CI` to look for.
- It **fails closed when there are zero runs**. That is the realistic accident (a tag on a commit CI never saw), not a tag on a commit CI rejected; a "did it fail?" test would wave it through.
- Both carry a `skip_ci_check` input for an emergency publish, which logs a warning naming the commit so the bypass is visible.

**Sprint tags come in three kinds, each cut from its own branch: candidate `YYYYMM-sN-rcN` from `develop`, release `YYYYMM-sN` from `main`, hotfix `YYYYMM-sN.M` from `release/YYYYMM-sN`. Never `feature`.** Cutting the release tag also creates `release/<sprint>`; hotfixes are PRs into that branch, and `sync-release-branch.yml` opens carry-back PRs into `develop` and `feature` (merge commit, not squash). `base` is only for `v*.*.*` and extra tags (default `main`; `develop` or `main`), sprint tags ignore it. Merges into `feature` run no CI — `pull_request` runs record the PR head, not the resulting merge commit — so the gate will refuse a tag cut there.

**Two GitHub behaviours the release path depends on**, both of which look like bugs when you hit them:

- **A tag pushed with `GITHUB_TOKEN` does not trigger `on: push: tags`** — GitHub suppresses it to prevent recursion. That is why `create-release.yml` creates the tag through the REST API and then dispatches `build-images.yaml` explicitly; `workflow_dispatch` is an exception to the suppression. A version that did `git push --follow-tags` would create the tag and silently build nothing.
- **A workflow is not dispatchable until it exists on the default branch.** A new workflow on a side branch will not appear in the Actions tab or accept `gh workflow run`, even though the file is present.

## Commit messages

- Keep them short: a single Conventional Commits subject line (e.g. `fix(api): reject expired consent tokens`), with a brief body only when the reason isn't obvious.
- **No AI attribution.** Do not add `Co-Authored-By: Claude`, `Generated with Claude Code`, or any other AI/assistant trailer to commit messages or PR descriptions.

## Authoring pull requests

Split a change into one PR per block and stack them, as `.claude/rules/pull-requests.md` sets out. When you open a PR, include an **In Plain Terms** section in the description: a short, jargon-free explanation a non-expert teammate can follow — what the problem was and what the change does, in everyday language — alongside the usual Summary / Release Notes. Skip it only for a pure chore with no behavioural effect. This lives here as a Claude authoring rule rather than in the GitHub PR template on purpose, so PRs opened from other tools/flows aren't forced through it. For release and promotion PRs, use the `release-pr-notes` skill from the `bluedots` plugin marketplace; it writes every release section, including Breaking changes / config and What users will notice.

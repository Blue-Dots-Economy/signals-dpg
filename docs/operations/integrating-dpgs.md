# Integrating DPGs (aggregator-dpg, voice-dpg)

Other DPGs on the network — today `aggregator-dpg` and `voice-dpg` —
authenticate to Signals via a **service apikey** plus a per-request
**acting-org assertion** header. Plan 1 (`chore/plan-1-aggregator-service-auth`)
shipped the auth foundation described here.

The pattern is small on purpose: a single apikey identifies the calling DPG;
a header tells Signals which aggregator that DPG is speaking on behalf of for
this particular request.

## The two-header model

Every call from an integrating DPG into the `/api/v1/admin/*` scope sends two
headers:

| Header | Purpose |
|---|---|
| `x-api-key: <key>` | Identifies the calling DPG (`aggregator-dpg` or `voice-dpg`). The shared `auth_middleware` (`apps/api/plugins/auth/auth_middleware.ts`) resolves the key to its owning user and populates `request.user`. |
| `x-acting-org-id: <org_id>` | Identifies the org the call is acting on behalf of: your own `network_service` org, or an aggregator's `organisations.id` from aggregator-dpg. The `acting_org_preHandler` (`apps/api/src/middleware/acting_org.ts`) validates it and populates `request.acting_org`. |
| `x-acting-coordinator-id: <uuid>` | Needed when a service client acts for an aggregator: the coordinator (aggregator-dpg `users.id`) the call is for. See [Which profiles a call reaches](#which-profiles-a-call-reaches). |

The mental model: **the apikey says who the messenger is; the header says
who they are speaking for.** A single key serves many aggregators because
the integrating DPG is a trusted intermediary that asserts the right org
per request.

Notes on `auth_middleware`:

- Apikey auth has priority over session auth. If `x-api-key` is present and
  invalid the middleware returns `403 INVALID_API_KEY` immediately — it does
  not fall back to session auth.
- If `x-api-key` is absent the middleware falls back to a session lookup
  (used by the UI). The `/api/v1/admin/*` scope assumes the apikey path —
  the `acting_org` preHandler will return `401 UNAUTHENTICATED` if no
  `request.user` was set by an apikey.
- The middleware is gated by `AUTH_MIDDLEWARE_ENABLED` (defaults to `true`).
  See `docs/operations/secrets.md` for the env knob.

## Migrating to Keycloak client-credentials (in progress)

`x-api-key` is being replaced by a standard OAuth2 **client-credentials**
bearer token, as part of the Keycloak migration
(`docs/superpowers/plans/2026-07-23-keycloak-migration-design.md` §5).

**Signals accepts both during the transition.** That compatibility window
exists precisely because aggregator-dpg and voice-dpg live in separate repos
and cannot cut over in the same deploy. `x-api-key` keeps working until every
partner reports zero traffic on it (rollout step R6), and is only removed at
R8. **Nothing about the old path changes today — no action is required to keep
working.**

### What changes, and what does not

| | Today | After |
|---|---|---|
| Who is calling | `x-api-key: <key>` | `Authorization: Bearer <access token>` |
| Who they act for | `x-acting-org-id: <org_id>` | **unchanged** — acting-org is orthogonal to authentication |
| `request.user` / `request.acting_org` | — | **unchanged shape**, so every route behaves identically |

Only the first row changes. The second header stays, and so does the mental
model: the credential says who the messenger is, the header says who they are
speaking for.

### Obtaining a token

Each integrating DPG gets its own **confidential client** in the shared
`bluedots` realm and exchanges its client secret for an access token:

```bash
curl -X POST "$KEYCLOAK_URL/realms/bluedots/protocol/openid-connect/token" \
  -d grant_type=client_credentials \
  -d client_id=aggregator-dpg \
  -d client_secret="$AGGREGATOR_DPG_CLIENT_SECRET"
# -> { "access_token": "eyJ...", "expires_in": 300, ... }
```

Then call signals exactly as before, swapping the credential header:

```bash
curl 'http://localhost:2742/api/v1/admin/participant?email=asha@example.com' \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'x-acting-org-id: <organisation uuid>' \
  -H 'x-acting-coordinator-id: <coordinator uuid>'
```

Cache and reuse the token until shortly before `expires_in`; do not fetch one
per request.

### How a client maps to a service user

**By convention: the Keycloak client id must equal the `organization.slug` of
that DPG's service org in signals.** There is no new table and no extra claim
— the client id is looked up as a slug, and the org's member with
`role='service'` is the identity the request runs as. That is the same
`organization` / `member` / service account triple the seed script already creates, so
an existing deployment needs no data migration; the service user id an
integrating DPG resolves to is identical on both credentials.

If the slugs and client ids do not line up, signals returns
`403 SERVICE_ACCOUNT_NOT_PROVISIONED` and logs the client id it could not
resolve.

### Signals-side configuration

Two env vars gate this (both in `packages/config/src/secrets.ts`):

| Var | Meaning |
|---|---|
| `AUTH_PROVIDER` | `keycloak` is the only value (`dual` and `betterauth` have both been removed — #517). Bearer service auth is therefore **unconditionally live**; it is no longer gated behind a provider flip. |
| `KEYCLOAK_SERVICE_CLIENT_IDS` | Comma-separated client ids allowed on the service path, e.g. `aggregator-dpg,voice-dpg`. **Empty by default**, so no client can use service auth until an operator names it. |
| `KEYCLOAK_FORWARDED_CLIENTS` | Comma-separated `<user client>:<service client>` pairs, e.g. `aggregator-portal:aggregator-dpg`. A logged-in user's token from the user client, forwarded by that DPG, runs as the paired service account with the acting org taken from the token (see "Forwarding a coordinator's token" below). **Empty by default** (off). A malformed pair, a user client that is also in either list above, a service client missing from `KEYCLOAK_SERVICE_CLIENT_IDS`, or an empty `OPA_URL` fails startup. |
| `OPA_URL` | Base URL of the OPA sidecar that checks a forwarded coordinator's roles, e.g. `http://localhost:8181`. Empty by default; **required** when `KEYCLOAK_FORWARDED_CLIENTS` is set. |
| `OPA_TIMEOUT_MS` | How long Signals waits for OPA before refusing with `503 PERMISSIONS_UNAVAILABLE`. Default `500`. |

`KEYCLOAK_SERVICE_CLIENT_IDS` is deliberately separate from
`KEYCLOAK_ACCEPTED_CLIENT_IDS` (the human/session clients). Because signals
shares one realm with aggregator, keeping the two lists apart is what stops a
token from the public `signals-ui` client being honoured as a service account,
and stops an integrating DPG's token being provisioned as a human user.

A client listed in both `KEYCLOAK_SERVICE_CLIENT_IDS` and
`SERVICE_NARROWED_CLIENT_IDS` (empty by default) is a narrowed client, such as
the QR form's token. It may call only the routes marked for narrowed callers,
otherwise `403 SERVICE_ROUTE_NOT_ALLOWED`, acts only for an `aggregator` org,
and is limited to `QR_RATE_LIMIT_PER_MINUTE` requests a minute per acting org
(default 60).

### Failure codes on the bearer path

| Status | `code` | Meaning |
|---|---|---|
| 401 | `TOKEN_EXPIRED` | Token past `exp`. Fetch a new one. |
| 401 | `UNAUTHORIZED` | Malformed token, bad signature, or wrong issuer. |
| 403 | `TOKEN_CLIENT_REJECTED` | Valid realm token, but the client is not one signals serves. |
| 403 | `SERVICE_CLIENT_NOT_ALLOWED` | Client is not in `KEYCLOAK_SERVICE_CLIENT_IDS`. |
| 403 | `SERVICE_ACCOUNT_NOT_PROVISIONED` | No service org/user matches the client id (see the slug convention above). |
| 403 | `FORWARDED_ROUTE_NOT_ALLOWED` | A forwarded user token on a route that does not act for an org. Use the service token for that call. |
| 403 | `CAPABILITY_NOT_HELD` | A forwarded coordinator whose roles do not allow the route's capability (the message names it). Give the coordinator the role in aggregator-dpg. |
| 503 | `PERMISSIONS_UNAVAILABLE` | Signals could not get a permission decision from OPA for a forwarded token (down, slow, or no policy loaded). **Retryable.** |
| 401 | `FORWARDED_TOKEN_REJECTED` | A forwarded user client's token whose `aud` does not include `signals-api` (`KEYCLOAK_API_CLIENT_ID`). Add the audience mapper to the user client. |
| 503 | `IDENTITY_PROVIDER_UNAVAILABLE` | Signals could not reach Keycloak to verify. **Retryable** — this is not an auth failure. |

Treat `503` differently from `401`: it means the token was never judged, so a
retry with the *same* token is correct.

### If both credentials are sent

`x-api-key` wins. Precedence is unchanged from before the window, so a partner
mid-migration sees identical behaviour on the old path. Send one or the other.

## Acting org: the header is becoming a token-verified assertion

**Nothing about the `x-acting-org-id` header changes** — same name, same value,
still sent on every acting-org call. What changes is that signals will stop
taking it on trust.

### Why

`acting_org_preHandler` today validates that the asserted org exists and is an
allowed type, and that the caller is a member of *some* org. It never checks
membership of the **asserted** org. Since the org reads of participant profiles
scope decrypted participant PII by the acting org and coordinator,
a caller asserting another aggregator's org id reads that aggregator's
participants. That has been held together by the trusted-intermediary model; a
bearer token lets signals verify it instead, because a claim cannot be forged by
the caller whereas a header can.

### The model

Your token carries **`signals_acting_orgs`** — the set of org ids you may act
for. The header still selects which one a given request uses, and signals rejects
any header value outside the set.

| Your token's grant | `x-acting-org-id` | Result |
|---|---|---|
| `["*"]` | any existing org | allowed (today's behaviour) |
| `["org_a","org_b"]` | `org_a` | allowed |
| `["org_a","org_b"]` | `org_c` | **`403 ACTING_ORG_NOT_GRANTED`** |
| `["org_a"]` | *omitted* | allowed — a single-org grant needs no header |
| `["*"]` | *omitted* | `400 MISSING_ACTING_ORG` — a wildcard names no specific org |
| *no claim* | `org_a` | allowed under `claim_preferred`; refused under `claim_required` |

The grant authorises **which** org you may act for, not **what** you may do
there — the `organization.type` capability gate still applies exactly as today.

### Rollout: `ACTING_ORG_SOURCE`

Signals-side flag, mirroring `AUTH_PROVIDER`:

| Value | Behaviour |
|---|---|
| `header` | **Default today.** The header authorises itself; the grant is ignored even if present. Nothing to do. |
| `claim_preferred` | The grant is enforced **when the token carries one**; a token without one falls back to the header. **This is the window** — adopt at your own pace. |
| `claim_required` | A token with no grant is refused on acting-org routes. Terminal. |

Because `claim_preferred` falls back, **you do not need to coordinate a
simultaneous deploy.** An `x-api-key` caller carries no grant, so the old path
keeps working until `claim_required`.

### What you need to do

Nothing, until signals moves off `header`. When it does:

- Your Keycloak client needs a `signals_acting_orgs` mapper. Both DPG clients
  currently ship with a hardcoded `"*"` — see
  `infra/keycloak/realms/bluedots-realm.json` and
  `infra/keycloak/init/apply-user-profile.sh`.
- **`"*"` is provisional.** It preserves today's reach as an explicit, auditable
  grant rather than an unstated default, but it should be narrowed to the orgs
  each DPG legitimately serves. Tell us that set and we will enumerate it.
- Keep sending `x-acting-org-id` exactly as you do now. Only drop it if your
  grant names exactly one org.

### Forwarding a coordinator's token

A DPG listed in `KEYCLOAK_FORWARDED_CLIENTS` may send its logged-in
coordinator's own Keycloak access token as `Authorization: Bearer` instead of
its service token. Signals then:

- accepts the token only when its `azp` is the configured user client **and**
  its `aud` includes `signals-api`;
- runs the call as the paired service account, as the DPG's own token would;
  the coordinator (`sub`, `user_id`, `azp`) is logged for audit;
- asks OPA whether the coordinator's roles allow the route's capability. The
  roles come from the token's `roles` claim (a string or a list), which
  aggregator-dpg keeps in step with its database, and no role is inherited from
  a parent org. For an owner working as their own coordinator account, also send
  `x-acting-coordinator-id: <account id>`: only the token's
  `acting:<account id>:<role>` roles then count and only that coordinator's
  profiles are reached. An account the token does not list is
  `403 ACTING_COORDINATOR_NOT_GRANTED`. The policy, role
  catalogue and org tree come from aggregator-dpg as an OPA bundle. A refusal
  is `403 CAPABILITY_NOT_HELD` (when the policy is in `log` mode it is only
  logged); no answer from OPA is `503 PERMISSIONS_UNAVAILABLE`, in every mode;
- allows it only on routes that act for an org (they declare a capability,
  for example `/api/v1/admin/participant`); any other route returns
  `403 FORWARDED_ROUTE_NOT_ALLOWED`;
- allows only an `aggregator` acting org; a `network_service` org returns
  `403 ACTING_ORG_TYPE_NOT_ALLOWED`, so network-admin calls keep the service
  token;
- takes the acting org from the token whatever `ACTING_ORG_SOURCE` says. The
  grant must name exactly one org (a repeated org such as `["org_a","org_a"]`
  is refused, not merged):

| Coordinator token's grant | `x-acting-org-id` | Result |
|---|---|---|
| `["org_a"]` (or `"org_a"`) | *omitted* or `org_a` | allowed, acting for `org_a` |
| `["org_a"]` | `org_b` | `403 ACTING_ORG_NOT_GRANTED` |
| none, `[]`, `["*"]` or two orgs | any | `403 ACTING_ORG_CLAIM_MISSING` |

Service-only allowlists (`CUSTODIAN_MOVE_CLIENT_IDS`, `GEO_RESOLVE_CLIENT_IDS`)
do not admit a forwarded token: a custodian move (`POST /api/v1/items/{item_id}/custodian`)
and `geo/resolve` must keep using the service token.

### New failure codes

| Status | `code` | Meaning |
|---|---|---|
| 403 | `ACTING_ORG_NOT_GRANTED` | The asserted org is outside your token's grant. Not retryable — fix the grant or the assertion. |
| 403 | `ACTING_ORG_CLAIM_MISSING` | `claim_required` is on and your token carries no grant, or a forwarded user token does not grant exactly one org. Add or fix the mapper. |
| 403 | `ACTING_ORG_NOT_MEMBER` | Your service account is not a member of the `network_service` org you named, and no enforced grant lists that org by id (`"*"` does not count). Send your own service org's id. |

The existing `400 MISSING_ACTING_ORG`, `404 ACTING_ORG_NOT_FOUND` and
`403 ACTING_ORG_TYPE_NOT_ALLOWED` are unchanged.

## Voice fence (#1050)

A voice bot calls Signals with a service credential, so it could otherwise
read or change any participant its org can reach. The voice fence limits it
to the caller on the line. It is **off by default** and ships for `log` first.

| Variable | Meaning |
|---|---|
| `VOICE_FENCE_MODE` | `off` (default) skips the fence. `log` logs every refusal it would make (`voice_fence_would_refuse`, with the code and principal, never the number) and lets the request through, except past the per-minute limit, which it refuses. `enforce` refuses. |
| `VOICE_CLIENT_IDS` | Comma-separated service principals that are voice bots: a Keycloak service client id, or for an `x-api-key` the slug of the key owner's service org (today `raya-voice-bot`). Empty by default = no voice callers. |
| `VOICE_RATE_LIMIT_PER_MINUTE` | Requests a minute for each voice principal (default 120). One value for the whole instance. Fails open when Redis errors, is not connected or takes longer than 300 ms. |
| `VOICE_NUMBERS_ALERT_PER_HOUR` | Distinct caller numbers a principal may use in an hour before each new number logs `voice_many_numbers` (default 500). |

For a voice caller:

- **Routes.** Only `GET /admin/participant`, `POST /admin/participant`,
  `POST /action/perform` and the calls
  [kept until 28 March 2027](#kept-until-28-march-2027) answer it. Any other
  route is `403 VOICE_ROUTE_NOT_ALLOWED`. Request and response shapes are unchanged.
- **Caller number.** Today it is the number the request already names, read
  from exactly the field the route's handler reads: the phone of the body's
  `acting_as_user_id` account on `POST /action/perform`, the body's
  `phone_number` on `POST /admin/participant`, the query's `phone_number` on
  `GET /admin/participant`. No number is `403 VOICE_CALLER_NUMBER_MISSING`.
  `phone_number` or `acting_as_user_id` anywhere else (the other location, the
  other field, or the query field twice) is `403 VOICE_CALLER_NUMBER_AMBIGUOUS`. Where the number should come from (a
  header or a signed value from the telephony side) is still open; only
  `services/authz/voice_caller_number.ts` changes when it is decided.
- **Caller set.** The profiles owned by the accounts on the number's contact,
  plus the profiles that name that contact in `profile_contact`. A named
  profile (`item_id`, `source_item`) outside it is
  `403 VOICE_PROFILE_NOT_CALLERS`; `GET /admin/participant` drops such
  profiles from `items`. An email that lands on another person's account is
  `403 VOICE_CONTACT_CHANGE_BLOCKED`.
- **Rate limit.** Past `VOICE_RATE_LIMIT_PER_MINUTE` it is `429 RATE_LIMITED`
  with `Retry-After: 60`, in `log` as well as `enforce`, on every route open to a
  voice caller. The count is per principal: with an `x-api-key` that is the key
  owner's service organisation, so all its bots and keys share one count. The
  limit is one value for the instance: before switching to `log`, set it above
  the highest combined peak of any one principal.

`GET /action/fetch`, `POST /action/update-status` and `POST /item/lifecycle` do
not name the caller's number. In `log` each call logs
`VOICE_CALLER_NUMBER_MISSING` and goes through; in `enforce` each is refused with
that code. A bot must move to the new voice calls before its instance switches
to `enforce`.

Turn on `enforce` only after a release in `log` shows no unexpected refusals
(leave out the `voice_fence_would_refuse` lines of the three routes above: each
call to them logs one until the bot moves), the caller-number source is decided, and the voice clients exist in Keycloak
(bluedots-automation#419).

## Voice routes: signing in and naming the caller (#1271)

Every route under `/api/v1/voice` makes these checks. The fence above does not
apply there, and `VOICE_FENCE_MODE` does not switch them off.

**The key.** Each bot has its own Keycloak client. Its key is
`<client id>.<client secret>`, sent as `X-API-Key`; it does not change until the
secret does. A platform that can fetch tokens may send
`Authorization: Bearer <token>` from the same client instead.

- List the client id in `VOICE_CLIENT_IDS`, and in neither
  `KEYCLOAK_SERVICE_CLIENT_IDS` nor `KEYCLOAK_ACCEPTED_CLIENT_IDS`: a client in
  one of those is refused here, and a voice key is refused on every other route.
- A client turned off in Keycloak is refused within 5 minutes. A token the
  platform fetched itself is accepted until it expires.
- To change a key without a break, add a second client, move the bot, then turn
  off the first.
- Voice routes ignore `x-acting-org-id`.

**The caller.** Every request carries the number on the call, with its country
code (`+91…` or `91…`): in the `X-Caller-Phone` header or, where the platform
cannot fill a header, as `caller_phone` in the query of a `GET` or the body of
a `POST`. On an outgoing call it is the number that was dialled.

- The request reaches only the profiles that number owns or is named on. A
  minor's profile, a retired one and anyone else's are answered exactly like an
  id that does not exist.
- A caller aged 18 or under, or whose account is suspended, is refused.

**The call id.** Optional: the platform's own id for the call, as `X-Call-Id` or,
like the number, as `call_id`. It is written to the logs, so a transcript can be
matched to them, and it catches repeats (see **Repeats** below).

**Answers.** Voice platforms hide the body of any status but 200 from the bot, so
a refusal the caller can act on is `200` with
`{ "ok": false, "code", "message", "next_step" }`. `message` is safe to say aloud.
Other statuses have the same body and are faults the caller cannot fix. A
success is `{ "ok": true, "data": { … } }`.

| Status | `code` | Meaning |
|---|---|---|
| 200 | `U18_NOT_ALLOWED` | The caller is 18 or under. |
| 200 | `USER_BANNED` | The caller's account is suspended. |
| 200 | `ITEM_NOT_FOUND` | No such profile among the caller's, or the listing is not open any more. |
| 200 | `ACTION_NOT_FOUND` | No such request on the caller's profiles. |
| 200 | `INVALID_INPUT` | A field is missing or wrong; `next_step` names it. |
| 200 | `CONSENT_REQUIRED` | Terms, privacy or profile consent is missing or was withdrawn. `next_step` names what to send in `caller.consents`. |
| 200 | `AGE_REQUIRED` | An age is needed first: send `caller.age`. |
| 200 | `OWNER_ACTION_NEEDED` | Only the profile's owner can do it, or must fix something first. Do not ask the caller for it. |
| 200 | `CONTACT_SHARING_REQUIRED` | The caller has not agreed to share contact details. `message` holds the statement to read to them. |
| 200 | `PROFILE_NOT_LIVE` | The profile is a draft or paused. |
| 200 | `ACTION_LIMIT_REACHED` | The two already have an open request. |
| 200 | `SELF_ACTION_NOT_ALLOWED` | The listing is the caller's own. |
| 200 | `INVALID_STATUS_TRANSITION` | The request can no longer change that way, or not by this caller. |
| 200 | `APP_ONLY` | Phone numbers and email addresses are changed in the app. |
| 200 | `INVALID_TRANSITION`, `PAUSE_NOT_ENABLED` | The profile cannot be paused or unpaused now. |
| 200 | `PROFILE_LIMIT_REACHED` | The caller has as many profiles, or live profiles, as the network allows. |
| 200 | `INVALID_PHONE` | No account can be opened: the number is not a mobile in one of the instance's countries. |
| 400 | `CALLER_PHONE_REQUIRED`, `CALLER_PHONE_INVALID` | No number, or not a phone number with its country code. |
| 400 | `CALLER_PHONE_CONFLICT` | The header and the field hold different numbers. |
| 401 | `UNAUTHORIZED`, `INVALID_API_KEY` | No key, or a wrong one. |
| 429 | `RATE_LIMITED` | Past `VOICE_RATE_LIMIT_PER_MINUTE`, or a new number past `VOICE_NUMBERS_MAX_PER_HOUR`. See `Retry-After`. |
| 503 | `IDENTITY_PROVIDER_UNAVAILABLE` | Keycloak could not check the key. |

`VOICE_NUMBERS_MAX_PER_HOUR` (default 2000) is how many different numbers one bot
may call for in an hour. Numbers already used in that hour go on. Set it above
the instance's busiest campaign.

### `GET /api/v1/voice/caller` (#1065)

The first call of a conversation: who is calling, their profiles, and what each
one allows.

| Query | Meaning |
|---|---|
| `include=requests` | Adds the requests on the caller's profiles, open ones first. |
| `include=matches` | Adds `matches`: the top listings, as `POST /search` returns them, for the caller's newest profile that can start a request. One entry for each kind of listing. Empty when no profile can start one, null when the search failed. Both: `include=requests,matches`. |
| `fields=role,positions` | Keeps only these profile fields in `details`. |
| `limit` | How many profiles, and how many requests: 5 by default, 10 at most. `more_profiles` and `more_requests` say when there are others. |

- `relation` is `owner` or `contact` (the profile names the caller).
- `details` holds the profile, private fields included, without phone numbers or
  email addresses. The other party's are never returned either, even after a
  request is accepted: point the caller to the app.
- `can` lists what the caller can do with the profile now: `edit`, `pause`,
  `unpause`, `start_request`, `answer_request`. `needs` lists what stands in the
  way of starting or answering a request, as the code that call would refuse
  with. `OWNER_ACTION_NEEDED` means only the profile's owner can fix it.
- `missing_fields` lists what a draft still needs before it can go live.
- `actions` lists the kinds of request the profile can start, with the fields to
  ask for. `shares_contact` means contact details are shared on acceptance, so
  the caller must agree to that first.
- `details` on a request is what was sent with it, for example an interview time,
  without anything the sender's profile keeps private.
- `allowed_statuses` on a request is what the caller can change it to now.
- A limit on open requests or live profiles is checked when the change is made,
  so a listed action can still be refused.

### `POST /api/v1/voice/search` (#1272)

The top public listings, by words (`q`), for one of the caller's profiles
(`item_id`), or both. The bot needs no separate signals-search key.

- Left out: listings that already have an open request with that profile (with
  any of the caller's profiles when no `item_id` is sent), and the caller's own.
- `domain`, `network` and `item_type` pick the kind of listing, and are needed
  only when there is more than one. The refusal lists the choices.
- 5 results by default, 10 at most (`limit`). `details` is the short summary the
  network shows on its cards; `"fields": "role,salaryMin"` asks for others.
  Private and contact fields are never returned.
- `matched_to_profile` is false when the order does not come from the profile: no
  `item_id` was sent, search could not use the profile, or signals-search was
  unavailable and the newest are returned instead. Do not call those matches.

### Creating, changing and pausing a profile (#1273)

| Route | What it does |
|---|---|
| `POST /api/v1/voice/profiles` | Creates a profile, and the caller's account when they have none. |
| `POST /api/v1/voice/profiles/{item_id}` | Changes the fields sent in `details`; the others stay as they are. Owner only. |
| `POST /api/v1/voice/profiles/{item_id}/status` | `{ "status": "pause" }` or `"unpause"`. The owner, or anyone the profile names. |

```json
{
  "domain": "seeker",
  "caller": { "name": "Meena Rao", "age": 30, "consents": ["platform_terms", "privacy", "profile_creation"] },
  "details": { "name": "Meena Rao", "location": "Hubli", "age": 30 },
  "include": "matches"
}
```

Each answers with `profile`, as `GET /caller` describes it, after the change.
`message`, when present, is something to tell the caller, for example that the
profile stayed a draft because the limit on live profiles is reached.

- **`caller`** is what the person on the call said about themselves; the server
  records the current version of each document. It is saved first and stays saved
  when the rest is refused. `name` is kept only when none is on file. Leave out
  what `GET /caller` shows is on file.
- **Opening an account** needs a name, both `platform_terms` and `privacy` where
  the network has them and, where it asks for one, an age. Nothing is saved until
  they are all there.
- **The caller's own number** is filled in where the network keeps the profile's
  phone, unless `details` holds another. After that, phone numbers and email
  addresses change only in the app.
- **Consent for a profile** is `profile_creation`. To give it for a profile that
  exists, send it in `caller` to the change route, with or without `details`.
- **Who looks after a new profile** is whoever looks after the caller's newest one
  in that network and domain, else the instance's default. A change never moves it.
- **Repeats.** The same create sent again in the same call within 24 hours makes
  nothing new and answers with the first profile. Without a call id, the same
  number and body within 10 minutes is a repeat. Only a success is remembered.
  Setting the status a profile already has changes nothing.
- `include=matches` works as on `GET /caller`; `limit` is how many of each kind.

### Sending and answering requests (#1274)

| Route | What it does |
|---|---|
| `POST /api/v1/voice/requests` | Sends a request from one of the caller's profiles (`item_id`) to a listing (`listing_id`). |
| `POST /api/v1/voice/requests/{action_id}/status` | `{ "status": "accepted" }`, `"rejected"` or `"cancelled"`. The receiver accepts or rejects; the sender cancels until it is answered. |

```json
{
  "item_id": "…",
  "listing_id": "…",
  "details": { "role": "Welder", "interview_time": "2027-01-12T10:30:00+05:30", "interview_mode": "in_person" },
  "share_contact": true
}
```

Each answers with `request`, as `GET /caller` lists it, after the change. The
profile's owner and anyone it names can use both.

- **Sharing contact details.** Where the network shares them, sending and
  accepting are first refused with `CONTACT_SHARING_REQUIRED`. Read its `message`
  to the caller and send `share_contact: true` only if they agree.
- **`caller`** works as on the profile routes, without `profile_creation`. A named
  contact needs an account, an age and accepted terms of their own.
- **`action_type`** is needed only when the profile can send the listing more than
  one kind of request. `details` holds the fields that kind asks for, as listed in
  `actions` on `GET /caller`.
- **Repeats** of a create work as for profiles. Setting the status a request
  already has changes nothing.
- **The record.** The request's `created_by` and `updated_by` hold the person who
  acted, owner or contact. The consent record holds them too, with the bot's
  client id in `metadata.voice_client_id`.

## Organization types

The `organization.type` text column on the `organization` table carries one of
two values in this model:

- `network_service` — the integrating DPGs themselves (`aggregator-dpg`, the
  Raya voice bot). Their service users are members of these orgs. Created by
  the seed script locally, and by `provision_service_users.sql` in production.
- `aggregator` — rows copied from aggregator-dpg before signals-dpg#1264. They
  are no longer written. Until 28 March 2027 a service call may still send the id
  of one that was matched to its new ids: it is translated, and reaches only the
  coordinator it stood for, whatever `x-acting-coordinator-id` says. Any other
  caller, and a row with no match, gets `403 ACTING_ORG_TYPE_NOT_ALLOWED`.

An aggregator has no row in Signals. Its acting-org id is aggregator-dpg's
`organisations.id`, and Signals does not check that the id exists: an unknown one
simply matches no profile.

> **A third value, `voice`, was retired by #518.** It reached exactly as far as
> `network_service` — the ownership check runs only for `aggregator`, so every
> other admitted type got network-wide scope — which made it a synonym rather
> than a distinct authority, and a reviewer had to check both to learn they
> were the same. The voice bot's org is a `network_service` like any other.
>
> **The channel is now told apart by the Keycloak client id (`azp`), not the
> org type.** `request.service_client_id` carries it, and it is bound onto the
> request logger. Use it for audit and triage; never for authorization — that
> conflation is what the retired type got wrong.
>
> `organization.type` is plain nullable text, so the TypeScript union is a claim
> about the data rather than a guarantee from the database. Migration `0019`
> closes that with a `CHECK` constraint — `organization_type_allowed` — so a
> retired or unknown type is rejected at INSERT rather than surfacing later as a
> `403 ACTING_ORG_TYPE_NOT_ALLOWED` far from whoever caused it. `NULL` remains
> permitted; the preHandler refuses a null type on its own.
>
> **Before deploying `0019` to an instance, check the column's actual domain:**
>
> ```sql
> SELECT type, count(*) FROM organization GROUP BY type;
> ```
>
> Expect only `aggregator`, `network_service` and possibly `NULL`. Postgres
> validates a `CHECK` against existing rows when the constraint is added, so a
> single surviving `voice` row **fails the deploy migrate-Job** with
> `check constraint ... is violated by some row`. Retype the row before
> deploying; the constraint is not the place to discover it.

## Local dev setup

```bash
docker compose up -d db redis
pnpm db:init:api          # create the extensions, then run the deploy migrations
pnpm db:seed:services:api # create the integrating-DPG service user and apikey
```

The seed script (`apps/api/scripts/seed_service_users.ts`) is idempotent —
re-running it does not mint new keys. For each entry in its `SERVICES` list it
ensures:

1. An `organization` row with `type='network_service'` and the service slug.
2. A service account (`users` row with `account_type = 'service'`) for the service identity; it has no contact.
3. A `member` row linking that user to its network-service org with
   `role='service'`.
4. An `apikey` row (prefix `sk_signals_`) owned by that user.

> **`SERVICES` contains `aggregator-dpg` and `raya-voice-bot`** (#518), matching
> the production `provision_service_users.sql`, which also provisions
> `signals-search-client`.
>
> **Mind the two names for the voice bot.** Its organization slug is
> `raya-voice-bot`; its Keycloak client is `voice-dpg`. They were chosen
> independently and nothing enforces that they agree — which matters because
> `resolveServiceAccount` maps a client-credentials token to a service user by
> looking the **client id up as an organization slug**. A bearer token from the
> `voice-dpg` client therefore finds no org and fails
> `SERVICE_ACCOUNT_NOT_PROVISIONED`. That is latent rather than breaking today,
> because `KEYCLOAK_SERVICE_CLIENT_IDS` is empty by default and the voice bot
> authenticates with `x-api-key`. Reconciling the two names is its own change.

The minted apikeys print to stdout **on the first run only** — capture them
then. If you lose a key, the recovery path is to delete the corresponding
`apikey` row and re-run the seed.

## Which profiles a call reaches

Every profile stores the aggregator organisation and the coordinator that look
after it, as aggregator-dpg ids (`items.custodian_org_id` and
`items.custodian_coordinator_id`). A call made for an aggregator reaches:

| Caller | Reaches |
|---|---|
| Coordinator's forwarded token (`user_id` claim) | That coordinator's own profiles in the token's org |
| Org owner's forwarded token (no `user_id`; role `org_admin` or `network_admin`) | Every profile of the org and of the orgs below it |
| Service client, with `x-acting-coordinator-id` | That coordinator's own profiles in the acting org |
| Service client acting for an aggregator, naming no coordinator | None. Creating, the dashboard and the export answer `400 COORDINATOR_REQUIRED` |
| Service client acting for its own `network_service` org | Every profile in the served networks |

The header is ignored on a forwarded token, so it cannot widen one. Connections
and their events follow the profile. The token's role must also hold the route's
capability.

## Upserting a participant (tier-aware)

`POST /api/v1/admin/participant` is the single endpoint integrating DPGs
use to create or update participants. The behavior splits by the
`acting_org.org_type` asserted via `x-acting-org-id`:

| Tier                   | acting_org.org_type | Onboard new user | Read existing user's items                                     | Update item    | Insert additional item |
|------------------------|---------------------|------------------|----------------------------------------------------------------|----------------|------------------------|
| Ecosystem manager      | network_service     | yes              | yes (full list, served-domain scoped)                          | yes (`item_id`)| yes (omit `item_id`)   |
| Aggregator             | aggregator          | yes              | yes — but **only the coordinator's own users** (anyone else's returns `items:[]`) | no             | no                     |

There is no third tier. The voice bot acts at the ecosystem-manager tier,
because its org is a `network_service` (#518 retired the `voice` type that used
to sit here as "future"). When a voice instance is instead delegated to an
aggregator, it asserts that aggregator's `x-acting-org-id` and a coordinator, and picks up
the aggregator row above — no code change and no extra type needed, which is
the whole reason the third type was never required.

### Request

```http
POST /api/v1/admin/participant
x-api-key: <network_service or aggregator apikey>
x-acting-org-id: <org id>
content-type: application/json

{
  "email": "user@example.com",
  "name": "Asha P",
  "age": 35,
  "compliance": [
    { "key": "user_terms", "value": true },
    { "key": "user_privacy", "value": true },
    { "key": "profile_creation", "value": true }
  ],
  "channel": "bulk",
  "item_state": { ... item-schema-validated payload ... },
  "item_id": "optional-uuid-for-update-only",
  "item_locations": [{ "lat": 12.9251, "lng": 77.5938, "label": "Jayanagar" }],
  "network": "blue_dot",
  "domain": "seeker",
  "item_type": "profile_1.0"
}
```

Identity rule: at least one of `email` or `phone_number` must be provided.

**Coordinates (`item_locations`).** Optional. Send it when your own form
already resolved the participant's address to an exact point — e.g. they picked
a suggestion from a Places autocomplete, so you hold the lat/lng the geocoder
returned for that exact suggestion, which is better than anything Signals can
recover from the address text alone.

- **Omitted or `[]`** — Signals geocodes the item schema's primary location
  field out of `item_state`, exactly as it always has. This is the default and
  nothing changes for callers that don't send the field.
- **Non-empty** — the supplied points are stored and the address text is *not*
  geocoded over.
- On an update (`item_id`), supplied coordinates win over re-geocoding an
  edited address, and may be sent **without** `item_state` to move a profile's
  point without re-sending its fields. Echoing back the coordinates Signals
  already stored is a no-op rather than a fresh write.
- Privacy is unaffected by which path produced the point: if the domain
  declares its primary location field private, the coordinate is jittered
  100–250 m before storage either way. You can never persist an exact private
  address by sending it here.
- **Country check (#789).** When the instance sets `GEOCODING_COUNTRY` (e.g.
  `IN`) and mounts that country's boundary (`GEOCODING_BOUNDARY_PATH`), every
  supplied point must fall inside the country, or within 15 km of its drawn
  border (the default outline is coarse enough that real border towns sit a
  few km outside it).
  A point outside it fails the whole write with
  `400 { "error": "LOCATION_OUTSIDE_COUNTRY", "message": "Location <lat>, <lng> is outside the allowed region (IN)." }`
  and nothing is stored. The message names the point so a bulk operator can find
  the row. Echoed-back coordinates are not re-checked. Geocoded points are not
  checked either, because the geocoder is already restricted to the same country.

Each entry is `{ lat, lng, label? }`; `lat` must be -90..90 and `lng`
-180..180, both as JSON numbers (a stringified coordinate is a 400, not a
coercion).

**Consent (`compliance`).** Each entry names a consent the channel captured
from the user; only `value: true` is recorded, into the `consent_record`
ledger. Recognised keys: `user_terms`, `user_privacy` (user-level) and
`profile_creation` (item-level). Unknown keys are ignored. Versions are
derived server-side. See "Consent (`compliance`), age, and activation" below
for validation rules, age requirements, and how a profile gets promoted to
`live`.

### Response

```json
{
  "user_id": "...",
  "user_existed": true,
  "onboarded_at": null,
  "items": [
    {
      "item_id": "...",
      "item_network": "blue_dot",
      "item_domain": "seeker",
      "item_type": "profile_1.0",
      "lifecycle_status": "live",
      "item_state": { ... },
      "created_at": "...",
      "updated_at": "..."
    }
  ],
  "consent_recorded": 3
}
```

`onboarded_at` is set only when this call created a new user; null
otherwise. `items` is scoped to the networks this Signals instance
serves, and is **ordered newest first** by `created_at` (ties broken by
`item_id`) — a participant accumulates profiles, because a POST without
`item_id` inserts a new one every call, so a caller that reads only the
head of the list gets their most recent one. Two limits to know before
relying on that: it is **`created_at`, not `updated_at`**, so editing an
old profile does not lift it to the head (`updated_at` also moves for
writes the participant never made — lifecycle transitions, consent
promotion, the retire scrub — which would reshuffle the list invisibly);
and `created_at` is a millisecond-resolution default with a random-UUID
tiebreaker, so profiles written in the *same millisecond* come back in a
stable but arbitrary order rather than a genuinely newest-first one. `lifecycle_status` tells
the caller whether the profile is usable (`live`) or still
incomplete/gated (`draft`, `paused`).
`consent_recorded` is the number of `consent_record` rows written by
this call from the `compliance` array (0 when `compliance` was absent
or every entry was `false`/unrecognised).

### Consent (`compliance`), age, and activation

- `compliance` is an optional array of `{ key, value }`. Recognised keys:
  `user_terms`, `user_privacy` (user-level), `profile_creation` (item-level).
- **Accept-only:** any key sent as `false` → `400 CONSENT_DECLINED`; omit a key
  to skip it.
- **`user_terms` + `user_privacy` are a both-or-none pair** → one without the
  other is `400 USER_LEVEL_INCOMPLETE`.
- **On guardian-gated domains** (e.g. `seeker`), sending the consent pair
  requires `age` (integer years, stored as the `users.age` snapshot, #331) →
  else `400 DOB_REQUIRED`. Non-gated domains don't require it; an age already
  on file satisfies it.
- **Activation:** target an existing profile with `item_id` (no `item_state`
  needed) to add `profile_creation` and/or `age` and promote it. A user-level
  call with `age` and no item promotes all the user's eligible drafts.
- The legacy `terms_accepted` / `privacy_accepted` booleans have been **removed**
  (#692). They were ignored from #309 onward, but the docs still presented them
  as a way to record consent, so a caller sending them got `200` with
  `consent_recorded: 0` and no ledger row. Removal is non-breaking: the request
  body is not strict, so they are stripped rather than rejected — but they do
  nothing, and `compliance` is the only mechanism.
- `GET /admin/participant` returns `compliance: [{key, value}]` — the same shape
  the POST accepts, with keys `user_terms`, `user_privacy` and `has_age` — plus
  per-item `profile_consent_accepted` + `lifecycle_status`, so callers can see
  what's outstanding and which profile is usable. It replaced
  `user_consent { terms_accepted, … }` in #692.
- `GET /admin/participant?lifecycle_status=live,draft` returns only items in
  those statuses (**additive, #927**; any of `draft`, `live`, `paused`,
  comma-separated). Omitted, every item comes back as before, retired included.
  A user who owns no item in the requested statuses gets `items: []` with the
  real `compliance` values; a user owned by another coordinator gets
  `items: []` with every flag `false`, so do not read an empty filtered list as
  "owned elsewhere". An unknown value (or `retired`) is a `400`.
- `GET /admin/participant?limit=20` returns only the newest 20 items, after any
  `lifecycle_status` filter (**additive, #927**; 1–1000). Omitted, every item
  comes back. The POST response is never limited.
- **Every consent flag is version-scoped** (#692). `value` is `true` only when
  the consent was accepted at the document version this instance currently
  serves — resolved with the **same three discriminators the write side uses**:
  network, the participant's document set (`u18_documents` for a minor,
  `documents` otherwise), and the **brand stored on each row**, so a brand whose
  counter has diverged from the network default is answered against its own
  document rather than the default's. A participant who accepted an earlier version reports `false` and must
  be re-prompted — previously any accepted version counted, so a participant on
  a superseded document read as consented forever while the portal correctly
  re-prompted them, and the channel had no way to tell. `has_age` is unrelated to
  document versions.
- **Minors are rejected on the read too** (#692): `400 U18_NOT_ALLOWED` for
  `network_service` callers, matching the POST. `aggregator` callers
  are unaffected, because their use of this endpoint is a read-only identity
  probe that never reads consent. Minors onboard through the portal.
- `?network=` selects which network's consent documents define "current". It is
  optional and defaults to the served network; it is required only on an
  instance whose `SERVED_DOMAINS` spans more than one network, where there is no
  single current version to compare against (`400 NETWORK_REQUIRED`). A value
  the instance does not serve is **refused** (`400 NETWORK_NOT_SERVED`) rather
  than answered: an unknown network has no consent config, so every flag would
  come back `false` — indistinguishable from "not consented", which would make a
  channel re-collect consent the participant already gave.

### Error matrix (additions)

| Caller shape | HTTP | error | When |
|---|---|---|---|
| acting_org missing | 403 | `INVALID_ACTING_ORG` | request reached the handler without acting_org |
| acting_org_type is anything other than `aggregator` / `network_service` — including the retired `voice` (#518) | 403 | `ACTING_ORG_TYPE_NOT_ALLOWED` | the column is plain text, so an unknown or retired type is refused at the preHandler |
| network_service + invalid `item_id` (doesn't belong to user) | 403 | `ITEM_NOT_OWNED_BY_USER` | item ownership check failed |
| email + phone race | 409 | `USER_ALREADY_EXISTS` | another caller created the same identity between SELECT and signUp |
| email and phone each match an account, but not the same one | 409 | `IDENTITY_MISMATCH` | #1038. Nothing is written. Previously the email's account was used. Sent as problem details (`application/problem+json`) with `error` and `message` kept |
| `GET /admin/participant` + minor, caller is `network_service` | 400 | `U18_NOT_ALLOWED` | **not additive (#692).** The read now matches the POST: minors onboard through the portal. `aggregator` callers are exempt — their probe never reads consent. Reported only after the disclosure check, so it cannot reveal minor status to a caller not entitled to the user. |
| `GET /admin/participant` on a multi-network instance with no `?network=` | 400 | `NETWORK_REQUIRED` | **not additive (#692).** Consent documents are per-network, so version comparison needs one named. Single-network instances (all of them today) are unaffected — the served network is used. |
| `GET /admin/participant` + `?network=` naming an unserved network | 400 | `NETWORK_NOT_SERVED` | **not additive (#692).** A typo (`blue-dot`) previously returned 200 with every flag `false`. Callers that omit `?network=` are unaffected. |
| `item_state` fails the item schema | 400 | `INVALID_ITEM_STATE` | **additive (#785).** `message` names each failing field (`Invalid item_state: mobile_number: Enter a 10-digit mobile number, ncsJobId: is not an allowed field`), and the body carries the same as `fields: { "<field>": "<message>" }` (nested fields dotted, e.g. `address.city`). A failed `pattern` uses the field's `x-error-message` from `network.json`, else `Please enter a valid <title>.`, and never the raw regex; an `enum` lists its allowed values. Map `fields` keys straight onto your form inputs or CSV columns. |
| supplied `item_locations` point outside the instance's country | 400 | `LOCATION_OUTSIDE_COUNTRY` | see **Coordinates** above (#789). |
| new profile when the account is at its total profile limit | 409 | `PROFILE_LIMIT_REACHED` | body adds `limit_type: "total"`. The `message` ("This account has reached its profile limit. Retire any profile to add another.") carries no numbers (#927). Retired profiles do not count. |
| a profile that would go live while the account is at its live limit | 200 | — | **additive (#927).** Only on a domain with `profile_limits` in `network.json`. The profile is saved as `draft` and the body gains a top-level `message` ("Live profile limit reached. This profile has been saved as a draft. Pause or retire any live profile to publish it."); it is absent otherwise. Re-sending the profile by `item_id` once a slot is free makes it live. |
| update by `item_id` when another write retires, pauses or publishes the profile during the save | 409 | `ITEM_CHANGED` | **additive (#927).** The edit is not saved. `message`: "This profile changed while it was being saved. Reload it and try again." Re-read the participant and retry. |

### Migration from `/admin/onboard_participant`

The old endpoint is removed. Callers update:
- URL: `/admin/onboard_participant` → `/admin/participant`
- Body: `profile` → `item_state`
- Body: `profile_item_id` (not previously used) → `item_id` (now meaningful for network_service updates)
- Response: `profile_item_id` → `items: [...]` (full post-write set)

## Aggregator dashboard — multi-domain by_domain shape

`GET /api/v1/aggregator/dashboard` returns a per-domain rollup + paginated
items. Auth: an aggregator acting org. A coordinator gets their own profiles, the
org's owner the whole org's; a service call that names no coordinator gets
`400 COORDINATOR_REQUIRED`.

### Setup contract

- The response has one block per domain this instance serves for the network.
- `GET /dashboard?domain=seeker` narrows the response to one domain block. The
  value must be a served domain; else 400 `DOMAIN_NOT_CONFIGURED`.

### Endpoint

```bash
curl -X GET 'http://localhost:2742/api/v1/aggregator/dashboard?page=1&limit=50&status=at_risk' \
  -H 'x-api-key: <aggregator-dpg apikey>' \
  -H 'x-acting-org-id: <organisation uuid>' \
  -H 'x-acting-coordinator-id: <coordinator uuid>'
```

### Response shape

```jsonc
{
  "by_domain": {
    "seeker": {
      "rollup": {
        "total_items": 1247,
        "complete_profiles": 540,
        "has_applications": 894,
        "by_status": { "new": 84, "active": 612, "at_risk": 219, "inactive": 332 },
        "by_action_status": { "create": 1100, "accept": 421, "reject": 192, "cancel": 18 },
        "avg_items_per_user": 1.06,
        "avg_actions_per_user": 1.11,
        "mode_wise_counts": { "bulk": 800, "link": 320, "voice": 60, "self": 0 }
      },
      "items": [ /* per-item rows — see field list below */ ],
      "total_matching": 219,
      "next_cursor": "2"
    },
    "provider": {
      "rollup": { "total_items": 84 /* ... same 7-tile shape */ },
      "items": [ /* same 19-field row shape */ ],
      "total_matching": 12,
      "next_cursor": null
    }
  },
  "metadata": {
    "last_computed_at": "2026-05-26T07:00:00.000Z",
    "ttl_seconds": 3600,
    "refreshed": false
  }
}
```

#### Rollup field semantics

| Field | Meaning |
|---|---|
| `total_items` | COUNT of `item_metrics` rows in scope for this domain |
| `complete_profiles` | COUNT where `profile_completion_pct >= 100` |
| `has_applications` | COUNT where any canonical action bucket > 0 |
| `by_status` | Histogram of `profile_status` (always emits all 4 keys; missing → 0) |
| `by_action_status` | SUM of each canonical bucket count across all in-scope rows (`create`, `accept`, `reject`, `cancel`) |
| `avg_items_per_user` | `total_items / COUNT(DISTINCT owner_user_id)`. 0 if no rows. |
| `avg_actions_per_user` | SUM of all action counts / COUNT of users with at least one action. 0 if none. |
| `mode_wise_counts` | Histogram of `onboarded_via` |

#### Per-item row fields (19 fields, identical across all domains)

```jsonc
{
  "item_network": "purple_dot",
  "item_domain": "seeker",
  "item_type": "profile_1.0",
  "name": "itm_01HX...",                        // resolved display name or item_id fallback
  "onboarded_via": "bulk",

  "profile_status": "at_risk",
  "profile_completion_pct": 67,
  "profile_created_at": "2026-04-11T07:00:00.000Z",
  "profile_last_updated_at": "2026-05-22T07:00:00.000Z",
  "age_days": 45,

  "count_create": 4,
  "count_accept": 0,
  "count_reject": 3,
  "count_cancel": 1,

  "last_create_at": "2026-05-20T07:00:00.000Z",
  "last_accept_at": null,
  "last_reject_at": "2026-05-18T07:00:00.000Z",
  "last_cancel_at": "2026-05-19T07:00:00.000Z",

  "actionable_tags": ["missing_email"]
}
```

`name` is always non-null — the recompute resolves it from `display_name_field`
on the item schema (see below) and falls back to `item_id` if no field is
declared or the value is empty. `item_id`, `owner_user_id`, and
`onboarded_by_org_id` / `onboarded_by_coordinator_id` are intentionally absent from the row — they are implicit
from the acting org context.

### `?refresh=true` — force recompute

By default each domain is served from the `item_metrics` cache (TTL controlled
by `DASHBOARD_CACHE_TTL_SECONDS`, default 3600 seconds). Pass `?refresh=true`
to bypass the TTL gate and trigger an immediate recompute.

When `?refresh=true` the recompute uses the **blocking** `pg_advisory_lock`
instead of `pg_try_advisory_lock`. If another request is already recomputing
the same `(aggregator, domain)` pair, the caller waits until that recompute
finishes rather than being served stale data. `metadata.refreshed` in the
response reflects whether a recompute actually ran for at least one domain.

`?refresh=false` (or omitting the param) retains the normal TTL-based behaviour.

### Per-(aggregator, domain) recompute

Each `(aggregator, domain)` pair has its own staleness TTL and PG advisory
lock. Multi-domain aggregators recompute their domains in parallel; one
slow domain doesn't block the other. The top-level `metadata.last_computed_at`
is the earliest across the in-scope domains.

- Per-(aggregator, domain) rows live in `item_metrics`. `last_computed_at`
  per row is the TTL field.
- Each dashboard / export request reads `MIN(last_computed_at)` for the
  (aggregator, domain) pair. If older than `DASHBOARD_CACHE_TTL_SECONDS`
  (default 3600), the handler recomputes synchronously under a Postgres
  advisory lock keyed on `(aggregator_id, domain)`.
- Concurrent requests during a TTL-expired recompute don't pile up: the
  second-and-later requests see `pg_try_advisory_lock` return `false`, serve
  stale data, and let the in-flight recompute land within seconds.
- `metadata.refreshed: true` means *this* request triggered at least one
  domain's recompute; `false` means every in-scope domain was served from
  cache.
- First-ever read for an (aggregator, domain) pair (no rows) is treated as
  stale → triggers compute.

### Filtering + pagination

- `?domain=<one of the configured domains>` narrows the response to one
  domain block. Omit for all configured domains.
- `?status=<one of new|active|at_risk|inactive>` scopes the `items` list (the
  `by_status` rollup always shows the full status histogram regardless of the
  filter).
- `?page=1&limit=50` for offset pagination. Default page=1, default limit=50,
  max 500. Pagination applies inside each returned domain block.
- `total_matching` (per domain block) is the count after filter, useful for
  "showing N of M" UI badges.

The UI hits the API on every filter change. Use TanStack Query (or your
preferred fetcher) and key the cache by `(aggregator_id, domain, page,
limit, status)` with `staleTime: 60_000` so users navigating filters
back-and-forth don't re-fetch.

### network.json contract: metric_categories (canonical bucket vocabulary)

Each interaction that should be tracked in the rollup declares `metric_categories`
mapping its `event_schema.status` enum values to four canonical buckets:

```jsonc
"metric_categories": {
  "create": ["created"],
  "accept": ["accepted"],
  "reject": ["rejected"],
  "cancel": ["cancelled"]
}
```

The four canonical bucket names — `create`, `accept`, `reject`, `cancel` — are
fixed in code. Any key outside this set is a network-config validation error at
boot. Any of the four keys may be omitted (treated as empty). Multiple raw
status values may map to the same canonical bucket
(`"create": ["created", "submitted"]`).

`metric_categories: null` (or absent) on an interaction means
"not tracked in the rollup" — recompute contributes 0 for those counts.
Provider→seeker invite directions remain at null in the current pilot networks;
future product may populate them.

### network.json contract: `display_name_field`

Each `item_schema` entry in `network.json` may declare a `display_name_field`
pointing at a string property within its own JSON Schema. The property must not
be `private: true`. At recompute time, if the value at
`item_state[display_name_field]` is a non-empty string, that value becomes the
row's `name` in dashboard and CSV output. If the field is absent or its value
is empty/null/non-string, `name` falls back to the `item_id` string.

Example (Purple Dot provider):

```jsonc
"item_schemas": {
  "profile_1.0": {
    "display_name_field": "organisation_name",
    ...
  }
}
```

Validation at boot: if declared, the referenced property must exist in the schema
and must not have `"private": true`. A violation prevents the API from starting
(`NETWORK_CONFIG_INVALID`). Schemas where every personally-identifying field is
private simply omit `display_name_field` — items get `name = item_id`.

### network.json contract: `status_rules`

Each domain entry in `network.json` must have a `status_rules` array that
declares how a row's `profile_status` (`new`, `active`, `at_risk`, `inactive`)
is assigned at recompute time. Rules are evaluated top-to-bottom; the first
matching rule wins. The array must end with a `{ "when": "default" }` entry to
guarantee every row receives a non-null status.

```jsonc
"status_rules": [
  { "status": "new",      "when": { "item_age_days": { "lte": 7 } } },
  { "status": "active",
    "when": { "days_since_last": { "buckets": ["create", "accept"], "lte": 30 } } },
  { "status": "at_risk",
    "when": { "days_since_last": { "buckets": ["create", "accept", "reject"], "between": [31, 90] } } },
  { "status": "inactive", "when": "default" }
]
```

The three leaf predicates are `item_age_days` (days since profile was created),
`days_since_last` (days since the most recent action in one of the listed
canonical buckets — evaluates false if no such action exists), and `count`
(sum of canonical bucket counts). All accept `lt / lte / gt / gte / eq / between`
operators; `between: [a, b]` is inclusive on both ends. Top-level keys in a
`when` object are AND-ed; `all: [...]` and `any: [...]` combinators are also
available for explicit AND/OR grouping.

For the complete DSL grammar and validation rules, refer to the spec at
`docs/superpowers/specs/2026-05-26-metrics-config-driven-redesign-design.md`.
A missing `status_rules` array, a missing `default` tail, a `status` outside
the four canonical values, or a bucket name outside `{create, accept, reject,
cancel}` all prevent the API from starting.

### CSV export

```bash
curl -X GET 'http://localhost:2742/api/v1/aggregator/dashboard/export?status=at_risk' \
  -H 'x-api-key: <key>' \
  -H 'x-acting-org-id: <org_id>' \
  -o items.csv
```

Streamed `text/csv` response. Same staleness contract as the dashboard route,
including `?refresh=true` support. The body is generated row-by-row in pages of
5000 so 200k+ rows don't OOM the API process.

19-column layout (in order):

```
item_network, item_domain, item_type, name, onboarded_via,
profile_status, profile_completion_pct,
profile_created_at, profile_last_updated_at, age_days,
count_create, count_accept, count_reject, count_cancel,
last_create_at, last_accept_at, last_reject_at, last_cancel_at,
actionable_tags
```

`?domain=` filters the CSV the same way it filters the dashboard. Multi-domain
orgs see rows from every configured domain in the same CSV unless filtered —
the `item_domain` column tells you which domain each row belongs to.

CSV format notes:
- `name` resolves via `display_name_field` (see above); always non-null.
- `actionable_tags` is pipe-separated (`missing_phone_number|missing_email`) to keep one column per metric. Only schema-derived `missing_<required_field>` tags appear.
- Nullable timestamp cells emit an empty string.
- Standard RFC 4180 escaping: commas, quotes, newlines inside a value wrap the cell in double-quotes; embedded `"` doubles to `""`.
- Filename suggested via `content-disposition: attachment; filename="items_<org_id>_<YYYY-MM-DD>.csv"`.

### Follow-ups (not in pilot)

- **Async export + blob storage**: switch when sync export crosses ~2 min wall time, ~200k rows, or concurrent-export contention. Today's streaming is fine for current scale.
- **Pre-warming**: fire-and-forget recompute on participant onboard so the next dashboard hit is hot. Currently the optional cache invalidation is the simpler stand-in (delete the aggregator's rows on onboard).
- **`q` parameter (free-text search)**: requires a tsvector + GIN index on profile fields. Param is accepted by the schema but ignored today.
- **Inter-instance aggregation**: querying peer Signals instances. Out of pilot scope.
- **Recompute observability**: log/emit duration, processed count, failure rate per recompute.

## What the acting_org preHandler checks

`apps/api/src/middleware/acting_org.ts` runs after `auth_middleware` on
every `/api/v1/admin/*` route. Its checks (in order):

| Failure | HTTP | error code | Cause |
|---|---|---|---|
| `x-acting-org-id` header missing or blank | 400 | `MISSING_ACTING_ORG` | header not sent or empty after trim |
| `request.user` not set | 401 | `UNAUTHENTICATED` | apikey auth did not run (no `x-api-key`) |
| `acting_org_id` is neither an `organization` row nor a uuid | 404 | `ACTING_ORG_NOT_FOUND` | unknown org id. A uuid with no row is taken as an aggregator's |
| Row exists but its type is not `network_service` | 403 | `ACTING_ORG_TYPE_NOT_ALLOWED` | an old copied `aggregator` row, unless a service call sends one matched to its new ids (see [Organization types](#organization-types)), or a null or retired type |
| Caller's service user is not a member of any org | 403 | `SERVICE_USER_NOT_REGISTERED` | no `member` row for `request.user.id` |

On success the preHandler attaches:

```ts
request.acting_org = {
  org_id: string,
  org_type: 'aggregator' | 'network_service',
  service_user_id: string,
};
```

and Fastify continues to the route handler. The `FastifyRequest` type
augmentation is declared in `apps/api/types.d.ts`.

On the client-credentials path the request also carries
`request.service_client_id` — the Keycloak client id (`azp`) the token was
issued to. Since every service org is a `network_service`, `acting_org` says
the caller is a service and this says *which* service. Audit only.

## Deferred: per-org allowlist

Today's preHandler accepts **any** `aggregator` / `network_service`
org id from **any** service user that is a member of at least one org.
Tightening to "service user X can only assert orgs Y and Z" is intentionally
deferred.

The intended path when this is picked up:

- Encode the allowlist in a new column on `member` (today it carries only
  `role` and `team_id` — there is no permissions column) or a sibling table,
  depending on how granular the policy turns out to need to be.
- Add the membership-vs-acting-org check between the org-lookup and
  member-lookup steps in `acting_org.ts`.
- Surface a new error code (e.g. `SERVICE_USER_NOT_AUTHORIZED_FOR_ORG`,
  `403`) for the deny case.

This is safe to defer because:

- Apikeys are only minted by the seed script (operator-controlled).
- The blast radius of a leaked service apikey is "can act for any
  aggregator on this instance", which an operator already needs to assume
  as part of treating the key as a secret.

## Acting on behalf of a user (two tiers)

`POST /api/v1/action/perform` is a deprecated alias kept for service callers
(the voice bot); a browser session gets `403 SERVICE_CALLER_REQUIRED`. It
answers with `Deprecation` and `Sunset` headers. New callers use
`POST /api/v1/actions`, where an org acts for the owner of a profile in its
custody and there is no `acting_as_user_id` (signals-dpg#1060).

Two `acting_org.org_type` values may use `acting_as_user_id` on the alias:

- **`aggregator`** — scoped to profiles that aggregator is the custodian of:
  the `source_item` must belong to `acting_as_user_id` and be one the call
  [reaches](#which-profiles-a-call-reaches). The check is per profile, so
  after a custodian move (`POST /api/v1/items/{item_id}/custodian`) the old aggregator can
  no longer act from that profile. For counsellor-driven applications, future
  delegation models, etc.
- **`network_service`** — unrestricted; may act for any user in the
  network. The Raya voice bot runs at this tier (network-hosted service).

These are the only two. Every other `organization.type` — including the `voice`
type retired by #518 — is rejected with `403 ACTING_ORG_TYPE_NOT_ALLOWED`.

Status changes go to `PATCH /api/v1/actions/{action_id}` (see
[Status changes](#status-changes)). They take no `acting_as_user_id`: an org
changes the status of an action on a profile in its custody. The old
`POST /api/v1/action/update-status` still takes it, for voice bots only (see
[Kept until 28 March 2027](#kept-until-28-march-2027)).

### Required headers + body (perform)

```http
POST /api/v1/action/perform
x-api-key: <aggregator-dpg or network_service apikey>
x-acting-org-id: <aggregator or network_service org id>

{
  "action_type": "apply",
  "source_item": { ... },
  "target_item": { ... },
  "requirements_snapshot": { ... },
  "acting_as_user_id": "<target user id>"
}
```

For `/action/perform`, the source item must also be owned by the
effective actor — `403 SOURCE_ITEM_NOT_OWNED_BY_ACTOR` otherwise.

### Authorization matrix (perform)

| Caller shape | `acting_as_user_id` | Outcome |
|---|---|---|
| Session cookie | either | `403 SERVICE_CALLER_REQUIRED` |
| apikey-as-self | absent | Self-attribution. |
| apikey-as-self | present | `400 CANNOT_OVERRIDE_SELF` |
| `aggregator` apikey + acting_org | absent | `400 MISSING_ACTING_AS_USER_ID` |
| `aggregator` apikey + acting_org | present, user not found | `404 USER_NOT_FOUND` |
| `aggregator` apikey + acting_org | present, `source_item` is that user's profile and in this aggregator's custody | `201` |
| `aggregator` apikey + acting_org | present, `source_item` in another org's custody, with no custodian, or not that user's profile | `403 NOT_AUTHORIZED_FOR_TARGET` |
| `network_service` apikey + acting_org | absent | `400 MISSING_ACTING_AS_USER_ID` |
| `network_service` apikey + acting_org | present, user not found | `404 USER_NOT_FOUND` |
| `network_service` apikey + acting_org | present, user exists | `201` |
| any other org type, including the retired `voice` (#518) | (any) | `403 ACTING_ORG_TYPE_NOT_ALLOWED` |

### Audit columns

`item_actions.performed_by_org_id` + `performed_by_service_user_id` are
populated at create-time only (by `/action/perform` or `POST /actions`).
Status changes do not touch them. Inspect the columns to identify the on-behalf-of
caller:

- `network_service` org_id → voice / ecosystem-manager-driven action.
- `aggregator` org_id → counsellor / aggregator-DPG-driven action.
- `NULL` → self-acted (UI session or apikey-as-self).

`item_actions.performed_by_coordinator_id` is the coordinator an `aggregator`
call was made for. It is `NULL` for an organisation-wide call, a
`network_service` call and a self-acted one, and no route returns it.

These columns identify the **tier**, not the service: every integrating DPG
holds a `network_service` org, so `performed_by_org_id` cannot by itself tell
the voice bot from aggregator-dpg. On the client-credentials path that
distinction lives in `request.service_client_id` (`azp`), which is bound onto
the request logger. `item_actions.created_by` names who made the create, from
the verified caller: `service:<client id>` for a service token or `x-api-key`,
`account:<id>` for a signed-in owner or a forwarded coordinator token (the
coordinator, not the paired service account). A create from an instance that
predates this field is stored as `service:peer`.

There are no indexes on these columns today — query via
`WHERE performed_by_org_id = $1` sequentially when needed.

### Status changes

Status changes are `PATCH /api/v1/actions/{action_id}` with
`{ "status": "accepted", "remarks": "..." }` (one), and `PATCH /api/v1/actions`
with a list of `{ action_id, status, remarks?, version? }` (several, one result
per entry: a failing entry does not fail the others). An accept that reveals
contact details also carries `consent`, and a minor's accept the guardian's
`guardian_otp`, as before. Each change answers the action's new `version`. Send
it back as `If-Match: "<version>"` on the single change, or as `version` on a
batch entry, to refuse a change if someone else changed the action first (412
on the single change, `action_conflict` on the entry). There is no
`acting_as_user_id`: the caller is the party's own session, or an org whose
custody holds that party's profile.

`POST /api/v1/actions/{action_id}/status` and `POST /api/v1/actions/status-changes`
(with `action_status` in place of `status`) still work until their sunset and
answer `Deprecation` and `Sunset` headers. Move to the `PATCH` routes (#1178).

## Kept until 28 March 2027

These calls keep the shape of the last release for the voice bots that use them.
Do not build anything new on them.

| Call | What it does |
|---|---|
| `GET /api/v1/admin/participant?include_actions=true` | The lookup, with each profile's requests |
| `GET /api/v1/action/fetch` | One participant's requests, as a list |
| `POST /api/v1/action/update-status` | Accept, reject or withdraw requests for a participant |
| `POST /api/v1/item/lifecycle` | Pause or unpause a listing |

- They are for service callers only. A browser session gets
  `403 SERVICE_CALLER_REQUIRED`, except on the lookup, where the acting-org check
  refuses it first (`400 MISSING_ACTING_ORG` or `403 SERVICE_USER_NOT_REGISTERED`).
- They answer `Deprecation`, `Sunset` and `Link` headers. The `/api/v1/voice/*`
  calls that `Link` names are not available yet.
- Each use logs `rollover_call` with the calling service, method and route. A
  call refused earlier (bad key, unknown organisation, invalid request) writes
  no such line.
- The per-minute limit of the [voice fence](#voice-fence-1050) applies.

### Requests in the lookup (`include_actions=true`)

Each profile in `items` gains `actions`. Without the flag the response is
unchanged and is not deprecated.

```json
"actions": [
  {
    "action_id": "...",
    "action_type": "apply",
    "action_status": "accepted",
    "direction": "sent",
    "counterparty_item": {
      "item_network": "blue_dot",
      "item_domain": "provider",
      "item_type": "profile_1.0",
      "item_id": "...",
      "item_instance_url": "..."
    },
    "remarks": null,
    "created_at": "...",
    "updated_at": "..."
  }
],
"actions_truncated": true
```

- Every status, both directions, newest `updated_at` first, at most 100 per
  profile. `actions_truncated` is present only when there are more.
- `direction` is `sent` when the profile started the request, else `received`.
- No name or contact details of the other side.
- `actions` is `[]` for a minor's profile, and for a profile in a guardian domain
  whose owner has no age on file.
- **Who can use it:** a `network_service` org, or an old aggregator organisation
  id, when the service account is a member of the organisation it sends. A new
  aggregator id always gets `403 ACTING_ORG_NOT_MEMBER`, so a bot that changes
  ids must move to the new voice call.
- **Role in the old organisation:** any role except `service`. An `x-api-key`
  owner must have the role `service` in one organisation only. With two, Signals
  cannot tell which service it is, so the voice settings, the per-minute limit
  included, do not apply to it, and it cannot record platform consent again.

### Listing and answering requests

Both need `x-acting-org-id` naming a `network_service` org the service account is
a member of, and `acting_as_user_id` naming the participant.

**List:** `GET /api/v1/action/fetch?acting_as_user_id=<user id>&ownership_role=all`,
with the old filters, `limit` and `offset`.

- The other side's private name shows once the request is accepted, as before, if
  their profile is live. A minor's private name always stays masked.
- Requests of the participant's own deleted profiles, and of a minor's profile
  they hold, are not listed. Those of a retired profile still are.

**Answer:** `POST /api/v1/action/update-status`, one object or a list. Entries
are checked one by one: a failing entry does not fail the others.

```json
{
  "action_id": "...",
  "action_status": "accepted",
  "acting_as_user_id": "<user id>",
  "consent": { "acknowledged": true, "version": 1 }
}
```

- `action_status` is the new status: `accepted` or `rejected` by the receiver,
  `cancelled` by the sender before the receiver answers. After accepting, the
  receiver can only set `completed`. `rejected`, `cancelled` and `completed` are
  final. The last release accepted any text, in any order.
- Repeating a change that finished succeeds and changes nothing. A repeat sent
  while the first call is still running gives `ACTION_CONFLICT`.
- `CONSENT_REQUIRED` means one of two things, and the message says which: the
  accept carried no `consent`, or the participant withdrew the platform terms or
  privacy consent and must give it again before accepting or rejecting.

| Case | `fetch` | `update-status` (per entry) |
|---|---|---|
| No `acting_as_user_id` | `400 ACTING_AS_REQUIRED` | `ACTING_AS_REQUIRED` |
| No `x-acting-org-id` | `400 CANNOT_OVERRIDE_SELF` | `CANNOT_OVERRIDE_SELF` |
| Acting org is an aggregator | `403 ACTING_ORG_TYPE_NOT_ALLOWED` | `ACTING_ORG_TYPE_NOT_ALLOWED` |
| Service account not a member of the acting org | `403 ACTING_ORG_NOT_MEMBER` | `ACTING_ORG_NOT_MEMBER` |
| Participant not found | `404 USER_NOT_FOUND` | `USER_NOT_FOUND` |
| Participant aged 18 or younger | `400 U18_NOT_ALLOWED` | `MINOR_ACTION_CHANNEL_BLOCKED` |
| No age on file, guardian domain | `400 U18_NOT_ALLOWED` | `MINOR_ACTION_CHANNEL_BLOCKED` |
| `item_id` not the participant's | `403 FORBIDDEN_ITEM` | n/a |
| Not the receiver, or not the sender | n/a | `NOT_TARGET_ITEM_OWNER`, `NOT_SOURCE_ITEM_OWNER` |
| Withdrawing after the receiver answered | n/a | `RECEIVER_ALREADY_ACTED` |
| A status the network does not define | n/a | `ACTION_STATUS_UNKNOWN` |
| A status that does not follow the current one | n/a | `INVALID_STATUS_TRANSITION` |

### Pausing a listing

`POST /api/v1/item/lifecycle` with `{ "item_id": "...", "action": "pause" }` or
`"unpause"`, for a `network_service` acting org. It answers `item_id` and
`lifecycle_status`.

- The service account must be a member of the acting org, as for listing and
  answering requests. If not, it is `403 ACTING_ORG_NOT_MEMBER`. The last release
  did not check this here.
- `retire` was accepted in the last release and is now a 400. A person can still
  retire their own listing in the app.
- Unpausing is `422 CONSENT_REQUIRED` while consent is withdrawn: this profile's,
  or the platform terms or privacy of the account that owns it. The message says
  which. It must be given again first. That leaves the profile paused, so unpause
  it afterwards. Pausing is not affected.

## Moving a profile to another custodian (`POST /api/v1/items/{item_id}/custodian`)

Every profile has one custodian: an organisation and a coordinator in it
(`items.custodian_org_id`, `items.custodian_coordinator_id`). At creation it is
whoever onboarded the person. aggregator-dpg moves **one profile** to another
coordinator, in the same org or another, with this route; it decides who may
receive it, and Signals does not check that the ids exist.

**Who may call.** Only a service principal listed in Signals'
`CUSTODIAN_MOVE_CLIENT_IDS` (set it to `aggregator-dpg`; empty refuses every
caller), acting for an `aggregator` org (`x-acting-org-id`). The principal is the
Keycloak client id of a service token, or, for an `x-api-key`, the slug of the
service org that owns the key. The acting org need not be the current custodian.

**Request.** The profile's id is in the path; the body names who takes it:

```json
{ "org_id": "<organisation uuid>", "coordinator_id": "<coordinator uuid>" }
```

**Responses.** `200 { item_id, from_org_id, to_org_id, changed }`. Moving to the
current custodian is a no-op with `changed: false`, so a retry is safe. The
route's own errors are `application/problem+json` and carry `error` and `message`
like every other Signals error:

| Status | `error` | When |
|---|---|---|
| 400 | `INVALID_REQUEST` | The item id is not a uuid, or the body fails validation |
| 403 | `SERVICE_CALLER_REQUIRED` | Caller not in the allowlist, or acting org is not an aggregator |
| 404 | `ITEM_NOT_FOUND` | No profile with this id, or one in a network/domain this instance does not serve |
| 409 | `ITEM_RETIRED` | The profile is retired |
| 500 | `INTERNAL_ERROR` | Unexpected failure; nothing was changed |

Authentication and acting-org failures (401, 403, 404, 503) come from the shared
middleware as `application/json` `{ code?, error, message }`, as on every other route.

**What moves, and what stays.**

- Only the named profile moves. The person's other profiles keep their custodians.
- The account stays with the org that onboarded the person: age, user-level consent
  (`user_terms`, `user_privacy`), adding new profiles, and whether
  `GET /api/v1/admin/participant` acknowledges the person.
- After a move, access is per profile. The new custodian can decrypt, read, update
  (`POST /admin/participant` with `item_id`), act on behalf of the person from that
  profile, attach verification, and sees it on its dashboard and export. The old org
  loses all of that for this profile at once.
- A custodian that did not onboard the person gets `403 ACCOUNT_NOT_OWNED_BY_ORG` if
  an update sends `age` or user-level consent. Item-level changes are allowed.
- On `/action/perform`, an aggregator acting for a person whose `source_item` it does
  not hold gets `403 NOT_AUTHORIZED_FOR_TARGET` (it used to be checked per person).
- Signals publishes no "custodian changed" event yet (only the usual item upsert
  for the search index); that comes with the outbox (signals-dpg#1024). aggregator-dpg should treat its own `200` as the record of the move.

## Voice DPG follows the same pattern

The voice bot uses its own apikey from the seed (org slug `raya-voice-bot`) and
asserts `x-acting-org-id` set to either:

- the aggregator's organisation id, with `x-acting-coordinator-id`, when voice is
  hosted per-aggregator
  (e.g. BBMP runs its own voice instance for itself); or
- its own `network_service` org when voice is network-hosted with no
  aggregator behind it. Before #518 this was described as an org with
  `type='voice'`; that type is retired, and the network-hosted case is served
  by the `network_service` org it already has.

The Signals-side handler logic does not change — the voice bot and an
aggregator are interchangeable consumers from Signals' point of view. Routes that
need to discriminate do so via
`request.acting_org.org_type`.

## Related plans

- [Plan 1 — aggregator service auth](../superpowers/plans/2026-05-21-aggregator-service-auth.md) —
  auth model, `acting_org` preHandler and seed script.
- [Plan 2 — participant onboarding attribution](../superpowers/plans/2026-05-21-participant-onboarding-attribution.md) —
  next up: `POST /api/v1/admin/onboard_participant` for aggregator-dpg /
  voice-dpg to onboard participants, attributed back to the acting org.
- [Plan 3 — participant metrics service](../superpowers/plans/2026-05-21-participant-metrics-service.md) —
  the metrics dashboard each aggregator's UI reads.
- [Plan A — action perform on-behalf-of](../superpowers/plans/2026-05-22-action-perform-on-behalf-of.md) —
  voice DPG files actions on behalf of users it onboarded; adds the
  optional acting_org preHandler, two audit columns on `item_actions`,
  and the `resolve_acting_actor` helper.

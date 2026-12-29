# Local Setup

Get the app running on your machine. Follow the steps in order.

**Steps 1–5** run the **Signals DPG** backend + UI on their own. The optional
**aggregator-dpg** integration is at the end.

By default this runs the **blue_dot** network. To run a different one, see
[Choose a network](#choose-a-network).

## What you need first

| Tool | Version | Notes |
|------|---------|-------|
| **Node.js** | `>= 24` | `node -v` |
| **pnpm** | `>= 10` | Turn on with `corepack enable pnpm` (auto-uses the pinned `pnpm@11.1.2`). Don't use npm. |
| **Docker** + Compose v2 | recent | Use `docker compose` (v2), not legacy `docker-compose`. |
| **openssl** | any | Generate the PII key. |
| **git** | any | |
| **make** | GNU Make | **Aggregator only.** Not on Windows — see [Windows](#running-on-windows-no-make). |

Quick check:

```bash
node --version        # v24.x
pnpm --version        # 10.x+  (or run: corepack enable pnpm)
docker compose version
openssl version
```

---

## Step 1 — Clone + install

```bash
git clone https://github.com/Blue-Dots-Economy/Signals-DPG.git
cd Signals-DPG
pnpm install
```

## Step 2 — Make your settings file

There is **one** settings file at the repo root. It holds everything: backend,
database, cache, and the website (`VITE_*`) values.

```bash
cp .env.example .env
```

The copied `.env` is **already configured for a local blue_dot run** — it works
out of the box, no edits required. These values are set for you:

```dotenv
SIGNALS_PII_KEY='...'                 # a working dev key is pre-filled
SERVED_DOMAINS="blue_dot/seeker,blue_dot/provider"
NETWORK_CONFIG_LOCAL_FILE="../../examples/schemas/blue_dot/network.json"
VITE_API_URL=http://localhost:2742
VITE_NETWORK_ID=blue_dot
API_PORT="2742"
POSTGRES_HOST="127.0.0.1"   POSTGRES_PORT=5432
REDIS_HOST="127.0.0.1"      REDIS_PORT=5555
```

You can go straight to Step 3.

> **Optional:** `SIGNALS_PII_KEY` encrypts PII. The pre-filled key is fine for
> local dev; if you'd rather use your own, generate and set it in one command:
> ```bash
> # macOS (Linux: drop the '' after -i)
> sed -i '' -e "s#^SIGNALS_PII_KEY=.*#SIGNALS_PII_KEY='$(openssl rand -base64 32)'#" .env
> ```
>
> ⚠️ The shipped key is **for local development only** — generate a fresh one
> for any deployed environment.
>
> To run a network other than blue_dot, see [Choose a network](#choose-a-network).

## Step 3 — Start the database + cache

The Signals compose file only defines the two backing stores (`db`, `redis`);
the API and UI run on the host.

```bash
docker compose up -d db redis
```

Check both say `healthy`:

```bash
docker compose ps        # dpg-db and dpg-redis should be (healthy)
```

(Redis is the cache. Docker sets it up for you — nothing else to do.)

**Keycloak + Mailpit (required).** Keycloak is the only login provider (#517),
and the API refuses to start without `KEYCLOAK_BASE_URL` (pre-filled in `.env`
as `http://localhost:8080`). The root compose file doesn't define Keycloak, so
start it — with Mailpit, which catches the login emails — from `local-setup/`:

```bash
cd local-setup
cp .env.example .env     # compose needs this file; the dev defaults are fine
docker compose --profile keycloak up -d keycloak mailpit keycloak-init
cd ..
```

Keycloak serves on http://localhost:8080 (realm `bluedots`, admin console
`admin` / `KC_BOOTSTRAP_ADMIN_PASSWORD` from `local-setup/.env`); Mailpit on
http://localhost:8025. Only start `keycloak mailpit keycloak-init` here — a bare
`docker compose up` in `local-setup/` would also start a second Postgres/Redis
on the same ports as Step 3.

## Step 4 — Set up the database (first time only)

Run from the repo root, in order:

```bash
pnpm db:init:api           # create the extensions, then run the deploy migrations
pnpm db:seed:services:api  # create the service users (aggregator-dpg org, signals-search org + apikey)
```

- `db:init:api` builds the database the way a deploy does (the same migration
  runner, `apps/api/scripts/migrate.mjs`), so the custom migrations (for
  example the consent ledger's insert-only trigger) are there too. It is safe
  to re-run; it applies only the migrations not yet applied.
- A database built earlier with `db:push:api` has no migration ledger. If
  `db:init:api` refuses it, reset it: `docker compose down -v` then
  `docker compose up -d db redis`, and run this step again.
- The seed is **idempotent**. The signals-search apikey is random and printed
  **only on first mint** — unless `SIGNALS_SEARCH_API_KEY_HASH` (the key's
  SHA-256, base64url, no padding) is set, in which case that hash is stored. If
  lost, delete the `apikey` row and re-run the seed.
- **aggregator-dpg** gets an org but **no apikey**: it authenticates with a
  Keycloak client-credentials token (`SIGNALSTACK_AUTH_MODE=bearer`), mapped to
  the org whose slug equals its client id.
- **signals-search** gets an org and an apikey. signals-api calls search with
  the key; local integrators (e.g. the AI Diffusion agent) use the key and that
  org id on the admin API.

> **Only if integrating the aggregator:** the seed prints the aggregator-dpg
> `org_id`. Keep it — it's the aggregator's `SIGNALSTACK_ACTING_ORG_ID` in the
> [aggregator section](#optional--run-with-the-aggregator-dpg).

## Step 5 — Run it

Open two terminals. Run **both from the repo root** (`Signals-DPG/`) — the same
directory you've been in. Both commands read the **same** root `.env`, so
there's nothing extra to configure per terminal:

```bash
# terminal 1 — from Signals-DPG/
pnpm dev:api      # API on http://localhost:2742
```

```bash
# terminal 2 — from Signals-DPG/
pnpm dev:ui       # UI on http://localhost:5173
```

Confirm the API is up:

```bash
curl -s http://localhost:2742/api/v1/network/schemas | head
```

## Done

Open **http://localhost:5173** in your browser.

---

## Optional — Auth configuration

### Self-signup & login channels

- `SELF_SIGNUP_MODE` — `.env.example` sets `allowed` so local setups can
  self-register. Unset, the code default is `gated`: the public OTP login flow
  will NOT create new accounts, and participants are onboarded via
  `POST /api/v1/admin/participant` (aggregator/voice). Use `gated` for shared or
  prod environments.
- `LOGIN_CHANNELS` (default `email,phone`) — restrict login identifiers. e.g.
  `LOGIN_CHANNELS=phone` shows only the phone input and rejects email OTP.
- Admin-domain emails (`ADMIN_DOMAINS`) are exempt from the self-signup gate.

---

## Optional — Notification configuration

- `NOTIFICATION_SERVICE_ENDPOINT` — the notification-service base URL. Signals sends every
  notification to its `/v1/notify` endpoint as an event, with a bearer token for the Keycloak
  service client (`KEYCLOAK_API_CLIENT_ID` / `KEYCLOAK_API_CLIENT_SECRET`). Copy, sender identity
  and channels are notification-service config, edited through its admin API; see
  [`docs/operations/email-copy-overrides.md`](docs/operations/email-copy-overrides.md).
- `SUPPORT_EMAIL` — recipient for the in-app "Contact support" form, with Reply-To set to the
  submitting user. When unset, the form is disabled (API returns 503).

---

## Choose a network

Default is **blue_dot**. To run another network, change these lines in `.env`
and restart both `dev:api` and `dev:ui`.

| Network | `NETWORK_CONFIG_LOCAL_FILE` | `SERVED_DOMAINS` | `VITE_NETWORK_ID` |
|---------|-----------------------------|------------------|-------------------|
| blue_dot *(default)* | `../../examples/schemas/blue_dot/network.json` | `blue_dot/seeker,blue_dot/provider` | `blue_dot` |
| purple_dot | `../../examples/schemas/purple_dot/network.json` | `purple_dot/seeker,purple_dot/provider` | `purple_dot` |
| orange_dot | `../../examples/schemas/orange_dot/network.json` | `orange_dot/practitioner` | `orange_dot` |
| yellow_dot | `../../examples/schemas/yellow_dot/network.json` | `yellow_dot/student` | `yellow_dot` |

---

## Optional — use Google Maps or Mappls

The map works out of the box with **Leaflet** (free, no key). The UI and the
API each pick their provider; set both to the same value and restart
`pnpm dev:ui` and `pnpm dev:api`.

Google Maps:

```dotenv
VITE_MAP_PROVIDER=google-maps
VITE_MAP_PROVIDER_API_KEY=your-browser-key
MAP_PROVIDER=google-maps
MAP_PROVIDER_API_KEY=your-server-key
```

Mappls (MapmyIndia, India only). It needs two Mappls apps: a **Web
Application** key for the browser (the map, the search plugin, and the point
of a picked address through the plugin's `getPinDetails`), and a **Cloud
Application** key for the server, which geocodes addresses typed without
picking a suggestion.

```dotenv
VITE_MAP_PROVIDER=mappls
VITE_MAP_PROVIDER_API_KEY=your-mappls-web-app-key
MAP_PROVIDER=mappls
MAP_PROVIDER_API_KEY=your-mappls-cloud-app-key
```

Before deploying, ask Mappls to enable coordinates on both applications (Place
Details on the web application, Geocode on the cloud application); they are
not on by default. Without them a picked or typed address gets no point, and
the server logs a `config_error` (never stored as "not found").

The old names `VITE_GOOGLE_MAPS_API_KEY`, `GOOGLE_GEOCODING_API_KEY`,
`VITE_PHOTON_URL` and `PHOTON_URL` still work for one release.

Get a key from the [Google Cloud Console](https://console.cloud.google.com/):
create a project → enable the **Maps JavaScript API** (and **Geocoding API**
if you want address search) → create an API key. The key must **not** be
HTTP-referrer restricted for local use.

(Mapbox also works: `VITE_MAP_PROVIDER=mapbox` + `VITE_MAPBOX_ACCESS_TOKEN=...`.)

---

## Optional — run with the aggregator-dpg

Bring-up is one-directional: **Signals comes up first** and seeds the
aggregator-dpg service org (Step 4); the **aggregator** is then pointed at
Signals with that org id and a Keycloak client-credentials token.

```
┌────────────────────┐  Bearer token + x-acting-org-id  ┌────────────────────┐
│  aggregator-dpg     │ ───────────────────────────────▶│   Signals-DPG       │
│  (docker compose)   │  CLIENT_ID/SECRET, ACTING_ORG_ID │   api on :2742       │
└────────────────────┘                                   └────────────────────┘
```

**Prerequisite — `/etc/hosts`.** The aggregator's Keycloak and MinIO run in
containers reachable by hostname. Add once per machine (`make setup` does this
for you, or add by hand):

```bash
grep -E 'keycloak|minio' /etc/hosts
#   127.0.0.1 keycloak
#   127.0.0.1 minio
```

**1. Clone the aggregator** side-by-side with Signals-DPG:

```bash
git clone https://github.com/Blue-Dots-Economy/aggregator-dpg.git ../aggregator-dpg
cd ../aggregator-dpg
```

**2. Create its env.** First time on a machine:

```bash
make setup     # copies infra/env.local (or env.template) → .env, adds /etc/hosts entries
```

If `.env` and the hosts entries already exist, `make setup` is a no-op — skip it.

**3. Point the aggregator at Signals** using the seed values from Step 4. The
aggregator runs in Docker, Signals runs on the host, so reach the host via
`host.docker.internal`:

```dotenv
# aggregator-dpg/.env
SIGNALSTACK_BASE_URL=http://host.docker.internal:2742
SIGNALSTACK_AUTH_MODE=bearer
SIGNALSTACK_CLIENT_ID=aggregator-dpg    # Keycloak client; slug of the seeded org
SIGNALSTACK_CLIENT_SECRET=…             # that client's secret in the shared realm
SIGNALSTACK_ACTING_ORG_ID=org_…         # aggregator-dpg org_id from the Signals seed
SIGNALSTACK_TIMEOUT_MS=10000
```

Signals must accept that client: set `KEYCLOAK_SERVICE_CLIENT_IDS=aggregator-dpg`
in the Signals `.env`, with `KEYCLOAK_BASE_URL` pointing at the same Keycloak
the aggregator mints its token from.

Also fill any `change-me-*` placeholders (`openssl rand -hex 32`).

> Leaving `SIGNALSTACK_BASE_URL` blank **disables** the push to Signals. When
> set, `SIGNALSTACK_CLIENT_ID`, `SIGNALSTACK_CLIENT_SECRET` and
> `SIGNALSTACK_ACTING_ORG_ID` are all required.

**4. Bring up the full stack:**

```bash
make up        # docker compose up -d --build (postgres, redis, minio, keycloak, api, web, worker, nginx)
make ps
make logs
```

The aggregator runs its **own** Postgres (`:5433`), Redis (`:6379`), Keycloak
(`:8080`), MinIO, and Mailpit (`:8025`) — independent of the Signals containers.
Its Keycloak and Mailpit use the same host ports as the Signals ones from
Step 3, so stop those first (or remap `KEYCLOAK_PORT` / `MAILPIT_UI_PORT` in
`local-setup/.env` and point `KEYCLOAK_BASE_URL` in the root `.env` at the new port).

**5. Verify the integration** — exercise the aggregator → Signals auth path
directly with a client-credentials token (use your realm name):

```bash
TOKEN=$(curl -s http://keycloak:8080/realms/<realm>/protocol/openid-connect/token \
  -d grant_type=client_credentials -d client_id=aggregator-dpg \
  -d client_secret="$SIGNALSTACK_CLIENT_SECRET" | sed 's/.*"access_token":"\([^"]*\)".*/\1/')
curl -X POST http://localhost:2742/api/v1/admin/aggregator/upsert \
  -H "Authorization: Bearer $TOKEN" \
  -H "x-acting-org-id: $SIGNALSTACK_ACTING_ORG_ID" \
  -H 'Content-Type: application/json' \
  -d '{ "external_id": "agg_bbmp_001", "name": "BBMP", "slug": "bbmp" }'
# -> { "org_id": "org_<uuid>", "created": true }
```

A `200/201` with an `org_id` confirms the auth path works.

### Running on Windows (no `make`)

The aggregator's `Makefile` recipes are POSIX shell — Windows has no native
`make`, and GnuWin make doesn't help (it runs recipes through `cmd.exe`). Don't
fight it: `make` is just a thin wrapper, so run the underlying commands directly
in **PowerShell**. Docker Desktop, `docker compose`, `pnpm`, and `openssl` all
work natively on Windows. Steps 1–5 (Signals) are unchanged; only the
aggregator's `make` steps need substitutes.

**One-time setup** (replaces `make setup`):

```powershell
# from aggregator-dpg/
Copy-Item infra\env.local .env        # or infra\env.template
# add hostnames (Administrator PowerShell):
Add-Content -Path "$env:windir\System32\drivers\etc\hosts" -Value "127.0.0.1 keycloak`r`n127.0.0.1 minio"
```

**Daily commands** (from `aggregator-dpg/` in PowerShell):

| `make` target | Run directly |
|---|---|
| `make up` | `docker compose up -d --build` |
| `make down` | `docker compose down` |
| `make ps` | `docker compose ps` |
| `make logs` | `docker compose logs -f` |
| `make reset` *(destroys volumes)* | `docker compose down -v` |
| `make psql` | `docker compose exec postgres psql -U aggregator -d aggregator` |
| `make redis-cli` | `docker compose exec redis redis-cli` |

`host.docker.internal` resolves correctly on Docker Desktop for Windows, so
`SIGNALSTACK_BASE_URL` is unchanged.

---

## Daily / restart cheatsheet

```bash
# Signals (host processes + db/redis + Keycloak/Mailpit containers)
cd Signals-DPG
docker compose up -d db redis
(cd local-setup && docker compose --profile keycloak up -d keycloak mailpit keycloak-init)
pnpm dev:api          # terminal 1
pnpm dev:ui           # terminal 2

# Aggregator (full docker stack)
cd ../aggregator-dpg
make up               # or: make down (stop), make reset (DESTROYS volumes)
```

---

## If something breaks

| Problem | Fix |
|---------|-----|
| App won't start, error mentions `SIGNALS_PII_KEY` | You skipped Step 2. Run `openssl rand -base64 32` and paste it into `.env`. |
| `npm` errors | Use pnpm, not npm: `corepack enable pnpm`, then `pnpm install`. |
| Website loads but shows no data / "connection refused" | In `.env` set `VITE_API_URL=http://localhost:2742`. |
| "cannot find network.json" | In `.env`, the path must start with `../../` — e.g. `../../examples/schemas/blue_dot/network.json`. |
| `PARTITION_SETUP_FAILED` | You skipped Step 4. Run `pnpm db:init:api`. |
| Page won't load / database error | Docker not up. Run `docker compose up -d db redis` and wait for `healthy`. |
| Port already in use | Change `API_PORT` (API), `VITE_UI_PORT` (UI), `DATABASE_PORT`, or `REDIS_PORT` in `.env`. |
| Can't log in | Login runs through Keycloak — check it is up (`docker compose --profile keycloak ps` in `local-setup/`). The OTP is a random code minted by Keycloak, not `000000`: email codes land in Mailpit (http://localhost:8025); phone codes are in `docker compose logs keycloak \| grep -i otp`. `CREATE_TEST_OTP` only affects the guardian/U18 OTP. |
| CORS error / "No 'Access-Control-Allow-Origin'" / 500 on every API call | The UI is on a port other than 5173 (e.g. 5174 — a **duplicate** `dev:ui` took 5173). Kill extra dev servers (`pkill -f vite; pkill -f "tsx watch src/server.ts"`), start one `pnpm dev:ui`, and open **http://localhost:5173**. Only `3000/5173/2742` are CORS-allowed. |
| Aggregator can't reach Signals | Use `SIGNALSTACK_BASE_URL=http://host.docker.internal:2742` (not `localhost`) — the aggregator is in Docker. |

---

## References

- `readme.md`, `AGENTS.md`
- `docs/operations/integrating-dpgs.md` — the two-header service-auth model
- `docs/operations/secrets.md` — full env-var matrix
- `aggregator-dpg/SETUP.md` — aggregator stack + Keycloak mappers
- `aggregator-dpg/Makefile` — `make help` lists every target

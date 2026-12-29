# Blue Dots Exchange demo: bring-up and check guide

Brings up two Blue Dots instances (A and B) on one machine and checks each step,
from the handshake to discover. What the setup is and why: `EXCHANGE_DEMO_OVERVIEW.md`.

> Tested on 2026-12-14 on an existing setup; a run from an empty machine has not been done end to end yet.
> Updated 2026-12-16: local runs without embedding servers, and A serving job postings too. Steps 6, 8 and 9 were re-run in this mode.
> Updated 2026-12-17: steps 1 to 5 run from an empty Linux (amd64) machine; the fixes it needed are in steps 1.2, 3 and 5.1 and in Troubleshooting.
> Updated 2026-12-23: the whole handshake, publishing included, goes through each exchange's aggregator-dpg console (R2.10). Steps 6.1 and 6.2 were run this way; the console steps after them follow the same screens.
> Updated 2026-12-29: no manual register or publish (the `exchange-init` container does it at first start), and mappings are written and tested in the console editor, with no file or URL placed by hand (steps 6.3 to 6.6).

**Local runs use no embedding servers.** The two embedding servers need about 3 GB of memory each, and on a laptop they slow every step of the demo. In this mode both portals read records straight from Postgres: lists and the map work, typed search matches text, and results are newest first. Only "most relevant" ordering is not available. The exchange itself (handshake, sync, copies) does not use embeddings. Steps 1.4 and 5.3 set this up.

Every command runs from `signals-dpg/local-setup` unless a step says otherwise,
in one terminal: the shortcuts defined in step 1 exist only in that shell.

## 0. Prerequisites

| Need | Detail |
|---|---|
| Docker Desktop | Memory 10 GB without embedding servers (this guide). 12 GB or more only if you run the embedding servers (see Troubleshooting). |
| Tools | `git`, `curl`, `openssl`, `python3` |
| Registry login | `docker login dhi.io` with a Docker Hub account: needed to build the signals-dpg images |
| Repositories, branch `bluedots-exchange` in each | Cloned side by side: |

```
<parent>/signals-dpg
<parent>/signals-search
<parent>/exchange-adapter
```

Cloned somewhere else, set `EXCHANGE_ADAPTER_DIR` to its path (relative to
`signals-dpg/local-setup`, or absolute) before running `docker compose`.

```bash
cd <parent>/signals-dpg && git checkout bluedots-exchange
cd <parent>/signals-search && git checkout bluedots-exchange
cd <parent>/exchange-adapter && git checkout bluedots-exchange
```

## 1. Configure

### 1.1 Choose three keys

Any values work. These are local demo keys; keep them in this terminal.

```bash
A_KEY=sk_signals_$(openssl rand -hex 12)        # A's Adapter key (service user exchange-adapter on A)
B_KEY=sk_signals_$(openssl rand -hex 12)        # B's Adapter key (service user exchange-adapter on B)
SEARCH_KEY=sk_signals_$(openssl rand -hex 12)   # signals-api's key for signals-search, the same on both stacks
h() { printf %s "$1" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '='; }
echo "A_KEY=$A_KEY"; echo "B_KEY=$B_KEY"; echo "SEARCH_KEY=$SEARCH_KEY"
```

Write the three values down: the env files below need them.

### 1.2 Stack A: `.env`

```bash
cp .env.example .env
```

Replace the two generated-secret placeholders, or the API stops at boot with `SIGNALS_PII_KEY must be base64-encoded 32 bytes`:

```bash
sed -i.bak "s#^SIGNALS_PII_KEY=.*#SIGNALS_PII_KEY=$(openssl rand -base64 32)#; s#^INSTANCE_SHARED_SECRET=.*#INSTANCE_SHARED_SECRET=$(openssl rand -hex 32)#" .env
```

Then add these lines to `.env` (B reads `.env` too, then `stack-b.env` overrides). `.env` already has a `SERVED_DOMAINS` line: change it to the value below instead of adding a second one.

```dotenv
SIGNALS_API_IMAGE=signals-dpg-api:exchange
SIGNALS_UI_IMAGE=signals-dpg-ui:exchange
SIGNALS_SEARCH_IMAGE=signals-search:exchange
SEARCH_PLATFORM=linux/arm64                    # Apple Silicon; leave out on amd64
SERVED_DOMAINS=blue_dot/seeker,blue_dot/provider
NETWORK_CONFIG_FILE=./schemas/network.a.json
EXCHANGE_SIGNALS_SEARCH_API_KEY=<A_KEY>
EXCHANGE_SIGNALS_SEARCH_URL=http://signals-search-api:3100   # where remove and suspend purge copies; each stack reaches its own
```

### 1.3 Stack B: `stack-b.env`

```bash
cp stack-b.env.example stack-b.env
```

Then set `EXCHANGE_SIGNALS_SEARCH_API_KEY` to `<B_KEY>`. The file is git-ignored,
since it holds a key.

### 1.4 Both stacks: `.env.search`

```bash
cp .env.search.example .env.search
```

Set these lines (both stacks read this file; each reaches its own search service):

```dotenv
SIGNALS_SEARCH_URL=
SIGNALS_SEARCH_API_KEY=<SEARCH_KEY>
EXCHANGE_NETWORK_ID=blue_dot
```

`SIGNALS_SEARCH_URL` stays empty for local runs: both portals then read from Postgres and never call the search service, so no embedding server is needed. Set it to `http://signals-search-api:3100` only when the embedding servers run (see Troubleshooting).

### 1.5 Search settings per stack

```bash
cp .env.search.exchange.example .env.search.exchange       # A
cp .env.search.exchange.example .env.search.exchange.b     # B
```

| Setting | `.env.search.exchange` (A) | `.env.search.exchange.b` (B) |
|---|---|---|
| `EXCHANGE_ENABLED` | `true` | `true` |
| `EXCHANGE_ID` | `exchange-a.local` | `exchange-b.local` |
| `EXCHANGE_NETWORK_ID` | `blue_dot` | `blue_dot` |
| `EXCHANGE_ADAPTER_USER_ID` | Filled in step 5 | Filled in step 5 |
| `EMBEDDING_TIMEOUT_MS` | `60000` on Apple Silicon | `60000` on Apple Silicon |

### 1.6 Shortcuts

```bash
B()   { docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml "$@"; }
HA()  { docker compose -f docker-compose.exchange.yml run --rm --no-deps -T exchange-handshake "$@"; }
HB()  { B run --rm --no-deps -T exchange-handshake "$@"; }
sqlA() { docker exec signals-postgres   sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1"; }
sqlB() { docker exec signals-b-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1"; }
```

**Check:** `type HA HB sqlA sqlB` prints four function definitions.

## 2. Build images

```bash
cd <parent>/signals-search && docker build -t signals-search:exchange .
cd <parent>/signals-dpg/local-setup
docker compose -f docker-compose.exchange.yml build signals-api signals-ui signals-bootstrap exchange-adapter exchange-handshake
B build signals-bootstrap exchange-handshake
```

**Check:**

```bash
docker images --format '{{.Repository}}:{{.Tag}}' | grep -E 'signals-search:exchange|signals-dpg-api:exchange|signals-dpg-ui:exchange|exchange-adapter:dev'
```

Expected: the four images.

## 3. Start stack A

```bash
docker network create bluedots-exchanges        # once per machine
docker volume create bluedots-exchange-tls      # once per machine
docker compose -f docker-compose.exchange.yml --profile keycloak up -d
```

On Apple Silicon the registry runs under emulation and takes about a minute.

If the command ends with `dependency failed to start` (for example Keycloak unhealthy), fix the cause (see Troubleshooting) and run the same `up -d` again: the services that depend on it, such as `signals-api`, stay `Created` until then.

**Check:**

| Check | Command | Expected |
|---|---|---|
| Containers | `docker compose -f docker-compose.exchange.yml ps` | `signals-api` healthy; `exchange-a-adapter`, `exchange-a-edge`, `exchange-a-registry`, `exchange-a-vault` up |
| API | `curl -s localhost:2742/api/v1/auth/config` | JSON with `"exchangeNetworkId":"blue_dot"` and `"exchangeOnlyDomains":[]` |
| Adapter | `curl -s localhost:8092/health` | `"service":"bluedots-exchange-adapter"` |
| Schemas | `curl -s localhost:2742/api/v1/network/schemas \| python3 -c 'import json,sys; print([(e["domain"],e["item_type"],e.get("served")) for e in json.load(sys.stdin) if e.get("kind")=="domain_item_schema"])'` | `[('provider', 'job_posting_1.0', True), ('seeker', 'profile_1.0', True)]` |
| Portal | http://localhost:5173 | The portal opens |

## 4. Start stack B

```bash
B --profile keycloak up -d
```

**Check:**

| Check | Command | Expected |
|---|---|---|
| Containers | `B ps` | `signals-b-api` healthy; `exchange-b-*` up |
| API | `curl -s localhost:2743/api/v1/auth/config` | `"exchangeOnlyDomains":["seeker"]` |
| Adapter | `curl -s localhost:8093/health` | `"service":"bluedots-exchange-adapter"` |
| Schemas | The schemas command from step 3 with port `2743` | `[('provider', 'job_posting_2.0', True), ('seeker', 'profile_1.0', False)]` |
| Portal | http://localhost:3000 | The portal opens |

Both portals run on `localhost` and share cookies: to sign in to both, use two browser profiles or a private window.

## 5. Service users, keys and search

### 5.1 Seed the service users with the keys from step 1

```bash
docker compose -f docker-compose.exchange.yml run --rm --no-deps -T \
  -e EXCHANGE_ADAPTER_API_KEY_HASH=$(h $A_KEY) -e SIGNALS_SEARCH_API_KEY_HASH=$(h $SEARCH_KEY) \
  signals-bootstrap sh -lc "pnpm --filter api db:seed:services"
B run --rm --no-deps -T \
  -e EXCHANGE_ADAPTER_API_KEY_HASH=$(h $B_KEY) -e SIGNALS_SEARCH_API_KEY_HASH=$(h $SEARCH_KEY) \
  signals-bootstrap sh -lc "pnpm --filter api db:seed:services"
```

**Check:** each run lists `exchange-adapter` and `signals-search`. If a line says `apikey: (existing …)`, the stack was seeded before with another key: see Troubleshooting.

### 5.2 Set each stack's Adapter user id

```bash
sqlA "SELECT id FROM \"user\" WHERE email = 'exchange-adapter-svc@signals.local'"
sqlB "SELECT id FROM \"user\" WHERE email = 'exchange-adapter-svc@signals.local'"
```

Put A's id in `.env.search.exchange` and B's id in `.env.search.exchange.b`, as `EXCHANGE_ADAPTER_USER_ID=<id>`.

### 5.3 Start search without embedding servers, and recreate the services that read the keys

Only the search API runs: it answers the other exchange's sync and stores copies. The search worker runs once, to set up its database tables, and is then stopped; it only builds the search index, which needs an embedding server.

```bash
docker compose -f docker-compose.exchange.yml --profile search up -d --no-deps signals-search-api signals-search-worker
B --profile search up -d --no-deps signals-search-api signals-search-worker
sleep 30
docker stop signals-search-worker signals-b-search-worker
docker compose -f docker-compose.exchange.yml up -d --no-deps --force-recreate signals-api exchange-adapter
B up -d --no-deps --force-recreate signals-api exchange-adapter
```

The workers' log ends with `getaddrinfo ENOTFOUND tei-embeddings` before they are stopped: expected, the tables were set up before that.

Never run `up -d` for a whole stack with `--profile search` in this mode: it starts the embedding servers and the workers again. Start single services by name.

**Check:**

| Check | Command | Expected |
|---|---|---|
| Search A | `curl -s localhost:3100/ready` | `{"status":"ready"}` |
| Search B | `curl -s localhost:3101/ready` | `{"status":"ready"}` |
| Search settings | `docker inspect signals-b-search-api -f '{{range .Config.Env}}{{println .}}{{end}}' \| grep ^EXCHANGE_` (A: `signals-search-api`) | That stack's `EXCHANGE_ID`, `EXCHANGE_ENABLED=true`, `EXCHANGE_NETWORK_ID=blue_dot` |
| No embedding servers or workers | `docker ps --format '{{.Names}}' \| grep -E 'tei\|search-worker'` | Nothing |
| Portals read Postgres | `docker inspect signals-api -f '{{range .Config.Env}}{{println .}}{{end}}' \| grep ^SIGNALS_SEARCH_URL=` (B: `signals-b-api`) | `SIGNALS_SEARCH_URL=` (empty) |
| Search key | `curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:3100/v2/discover -H "x-api-key: $SEARCH_KEY" -H 'content-type: application/json' -d '{"context":{"messageId":"k","networkId":"blue_dot","domain":"seeker","itemType":"profile_1.0"},"message":{"intent":{}}}'` | `200` |

### 5.4 Optional: faster updates for a demo

By default A syncs from B every 15 minutes and the portals cache lists for 5 minutes. For a live demo, lower these on your machine only (do not commit them):

| Setting | File | Default | Demo |
|---|---|---|---|
| `federationRefreshSeconds` (how often A syncs from B) | `<parent>/exchange-adapter/deploy/exchange/config/exchange-a.yaml` (B: `exchange-b.yaml`) | `"900"` | `"5"` |
| `catalogIntervalSeconds` (how often the Adapter checks what is due; add the line under `federationRefreshSeconds`) | same | not set (30 s) | `"5"` |
| `cacheTTL` of the registry (agreements and keys) | same | `60s` | `5s` |
| `minimum_cache_ttl_seconds` of each domain (list and map cache) | `schemas/network.a.json`, `schemas/network.b.json` | `300` | `5` |

Then `docker restart exchange-a-adapter exchange-b-adapter signals-api signals-b-api`. A change on B then shows on A in about 10 seconds; reload the portal page, which keeps a list or map it has shown for 90 seconds. A mapping saved in the console is a new file and is read at once.

## 6. Handshake

### 6.1 Start aggregator in both stacks

The handshake is done by each exchange's network admin in the aggregator-dpg
console. `docker-compose.aggregator.yml` (profile `aggregator`) adds aggregator's
API and web to each stack: a database in the stack's Postgres, the stack's
Redis, and realm `aggregator` in the stack's Keycloak, which the stack's Adapter
trusts. Together about 0.5 GB.

```bash
export AGGREGATOR_DIR=<parent>/aggregator-dpg        # a checkout of branch bluedots-exchange-r2
docker compose -f docker-compose.exchange.yml --profile keycloak --profile aggregator build aggregator-api aggregator-web
docker compose -f docker-compose.exchange.yml --profile keycloak --profile aggregator up -d --no-recreate aggregator-web
AGG_WEB_PORT=4101 B --profile keycloak --profile aggregator up -d --no-recreate aggregator-web
```

To stop them: the same `up` commands with `stop aggregator-web aggregator-api`.

**Check:** `curl -s -o /dev/null -w '%{http_code}\n' localhost:4100/` (B: `4101`) prints `307`.

### 6.2 Sign in to both aggregator consoles

| Instance | Console | Network admin | Code from |
|---|---|---|---|
| A | http://localhost:4100 | `netadmin@exchange-a.local` | http://localhost:8025 |
| B | http://localhost:4101 | `netadmin@exchange-b.local` | http://localhost:8026 |

**Existing user — Sign in**, enter the email, **Continue**, then type the
6-digit code. Open **Exchange** in the menu.

**Check:** **Exchange** says "No other exchange is connected. Use Connect to add one.", and **This exchange** shows Published, revision 1 (step 6.3).

### 6.3 Each exchange is published at first start

Nothing to run. The `exchange-init` container of each stack registered and
published its exchange (revision 1, projection TTL 7200) when the stack started,
and does nothing on later starts.

```bash
docker logs exchange-a-init      # B: exchange-b-init
```

**Check:** the log shows `descriptor written at revision 1` (a later start shows
`already published at revision 1; nothing to do`). In each aggregator console,
**Exchange** → **This exchange** shows Published, revision 1, with a key
fingerprint and **Packs offered**, and **Connect** is enabled. To publish again
after a schema change, use **Publish** there.

### 6.4 Check what each exchange offers

```bash
curl -sk https://localhost:8443/.well-known/schema-packs.json     # A
curl -sk https://localhost:8444/.well-known/schema-packs.json     # B
```

| Exchange | Expected pack |
|---|---|
| A | `…/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml` and `…/schemas/blue_dot/seeker/profile_1.0/attributes.yaml` (A serves both domains) |
| B | `…/schemas/blue_dot/provider/job_posting_2.0/attributes.yaml` only |

### 6.5 The mapping

A has no `job_posting_2.0` schema of its own, so it needs a mapping from B's
`job_posting_2.0` to its `job_posting_1.0`. It is written, checked and tested in
A's console in step 6.6; nothing is placed on disk or hosted by hand. The
repository has the mapping to paste as the example:

```
<parent>/exchange-adapter/deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0.yaml
```

Open it and copy its text. To write one from scratch, use the two schemas
(B's `job_posting_2.0` in `local-setup/schemas/network.b.json`, A's
`job_posting_1.0` in `local-setup/schemas/network.a.json`) and this file as the
format reference: YAML with a `required` check and a JSONata `response`
transform.

For **Test on a sample record** before B approves, A has no live record yet, so
the console asks for one. Copy the text of
`deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0_v2.sample.json`
(one record in B's `job_posting_2.0`).

### 6.6 A connects to B

In A's aggregator console: **Exchange** → **Connect** → `exchange-b.local` → **Check**.

**Check:** Exchange B, status Active, a key fingerprint, and one pack
`blue_dot/provider/job_posting_2.0`. The fingerprint matches the one B's
network admin reads from B's published keys:

```bash
curl -sk https://localhost:8444/.well-known/jwks.json | python3 -c 'import json,sys,base64,hashlib; x=json.load(sys.stdin)["keys"][0]["x"]; print(hashlib.sha256(base64.urlsafe_b64decode(x+"="*(-len(x)%4))).hexdigest())'
```

Tick the pack. Under **Where each pack goes**, the page says "No matching
schema here: choose one of ours and add a mapping", and **Send request** stays
disabled.

Set **Our schema** to `blue_dot/provider/job_posting_1.0`. The **Mapping** editor
opens: paste the text of `job_posting_2.0.yaml` (step 6.5).

| Button | Expected |
|---|---|
| **Check** | "The mapping checks (YAML)." |
| **Test on a sample record** | "No live record is available for this pack. Paste one record of the other exchange (JSON) and test again." Paste the sample record, **Test with this sample**: **Output (our schema)** shows `role`, `positions`, `natureOfJob`, and "Our schema finds no errors in the output." |

Then **Send request**. The mapping is saved on A's front door as a new file,
`mappings/exchange-b.local/job_posting_2.0-<UTC time>.yaml`, and the request
records it.

**Check (sent):** **Requests** lists `exchange-b.local`, Sent, Pending, Delivered,
with **Edit mappings** and **Withdraw** while it is pending.

### 6.7 B approves

In B's aggregator console: **Exchange** → **Requests**.

**Check:** under **Waiting for your approval**, a request from `exchange-a.local`
asks for `blue_dot/provider/job_posting_2.0`. B's **Exchange** is still empty:
nothing is admitted before approval.

Click **Approve**.

### 6.8 Look at the agreements

| aggregator console | **Exchange** shows |
|---|---|
| A | Exchange B, Active, we copy `blue_dot/provider/job_posting_2.0`, it copies None |
| B | Exchange A, Active, we copy None, it copies `blue_dot/provider/job_posting_2.0` |

**Open** on A's Exchange B shows the summary tiles and, under **Data flow**, the mapping (**View** shows its text, **Edit** changes it), and **History** shows `connect` by
`netadmin@exchange-a.local` and `accepted received` by `exchange-b.local (message)`.

## 7. Test data on B

Three job postings in B's schema (`job_posting_2.0`). Both addresses use `2742`, the port B's API has inside its container (`2743` is only the host port); with `2743`, B cannot read the posting's schema and editing it fails. Private fields are stored as masks, as B's portal would store them. The third posting has an employment type the mapping does not convert, to show a rejection.

```bash
sqlB "CREATE TABLE IF NOT EXISTS i_p_bluedot PARTITION OF items FOR VALUES IN ('blue_dot') PARTITION BY LIST (item_domain)"
sqlB "CREATE TABLE IF NOT EXISTS i_p_bluedot_provider PARTITION OF i_p_bluedot FOR VALUES IN ('provider')"
sqlB "INSERT INTO items (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url, item_state, item_locations, created_by, lifecycle_status)
SELECT 'blue_dot','provider','job_posting_2.0', v.id::uuid, 'http://localhost:2742',
  'http://localhost:2742/api/v1/network/schema/blue_dot/provider/job_posting_2.0', v.state::jsonb, v.loc::jsonb, u.id, 'live'
FROM \"user\" u, (VALUES
 ('19000000-0000-4000-8000-000000000001',
  '{\"employerName\":\"Mysuru Textiles\",\"jobRole\":\"Tailor\",\"title\":\"Tailor\",\"numberOfOpenings\":4,\"employmentType\":\"FULL_TIME\",\"salary\":{\"min\":180000,\"max\":240000,\"currency\":\"INR\"},\"sector\":\"PRIVATE\",\"externalJobId\":\"NCS-1001\",\"candidateExperienceType\":\"Fresher\",\"workLocation\":\"M***\",\"contactPersonName\":\"R***\",\"contactPhone\":\"987***\",\"contactEmail\":\"r***@example.in\"}',
  '[{\"lat\":12.31,\"lng\":76.65,\"label\":\"Vijayanagar, Mysuru\"}]'),
 ('19000000-0000-4000-8000-000000000002',
  '{\"employerName\":\"Karnataka Transport\",\"jobRole\":\"Driver\",\"title\":\"Driver\",\"numberOfOpenings\":2,\"employmentType\":\"CONTRACT\",\"salary\":{\"min\":200000,\"max\":260000,\"currency\":\"INR\"},\"sector\":\"GOVERNMENT\",\"workLocation\":\"M***\",\"contactPersonName\":\"S***\",\"contactPhone\":\"944***\"}',
  '[{\"lat\":12.30,\"lng\":76.64}]'),
 ('19000000-0000-4000-8000-000000000003',
  '{\"employerName\":\"Mysuru Hospital\",\"jobRole\":\"Nurse\",\"title\":\"Nurse\",\"numberOfOpenings\":3,\"employmentType\":\"APPRENTICESHIP\",\"sector\":\"PRIVATE\",\"workLocation\":\"M***\",\"contactPersonName\":\"A***\"}',
  '[{\"lat\":12.32,\"lng\":76.66}]')
) AS v(id, state, loc)
WHERE u.email = 'exchange-adapter-svc@signals.local'
ON CONFLICT DO NOTHING"
```

**Check:**

```bash
sqlB "SELECT item_type, item_state->>'jobRole' AS role, lifecycle_status FROM items WHERE item_type = 'job_posting_2.0'"
```

Expected: three rows, `Tailor`, `Driver`, `Nurse`, `live`.

B's own portal shows them at once: http://localhost:3000/?view=list&domain=provider.

**Hiring contact for the actions demo (R2.4–R2.5).** The SQL above stores masks (`R***`, `987***`) in place of the hiring contact, and raw SQL cannot store the real values, which the API keeps encrypted. The masks are then all that B can share after an acceptance, so the seeker sees masked details. Before the actions demo, give each posting a test contact through B's API: make a provider account that can sign in the owner (`UPDATE items SET created_by = (SELECT id FROM "user" WHERE email = 'test-provider-1-b@example.in') WHERE item_id::text LIKE '19000000-%'` on B), sign in at http://localhost:3000 as that account, open each posting's edit page and set:

| Posting | Hiring Manager Name | Hiring Manager Mobile Number | Hiring Manager Email |
|---|---|---|---|
| Mysuru Textiles | Ravi Kumar | +919876500001 | ravi.textiles@example.in |
| Karnataka Transport | Suresh Gowda | +919876500002 | suresh.transport@example.in |
| Mysuru Hospital | Anita Rao | +919876500003 | anita.hospital@example.in |

These are test values. A contact is not resent after an acceptance, so set them before applying.

## 8. Sync: A copies B's job postings

```bash
curl -s -X POST localhost:8092/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-b.local"}'
docker logs exchange-a-adapter 2>&1 | grep 'exchange synced' | tail -1
```

**Check:** `exchange synced networkId=exchange-b.local schemaPack=…job_posting_2.0… accepted=2 … rejected=1`, with only the three test postings on B. Each other live job posting on B adds one to `accepted` or `rejected`. The Nurse posting is rejected: the mapping leaves out `APPRENTICESHIP` on purpose, so it has no `natureOfJob`, which A's schema requires. `EXCHANGE_MAPPING_DEMO_RUNBOOK.md` step 5 fixes the mapping.

```bash
sqlA "SELECT item_type, item_state->>'role' AS role, item_state->>'natureOfJob' AS type, item_state->>'hiringManagerName' AS manager, item_state ? 'hiringManagerPhoneNumber' AS has_phone, item_locations, item_schema_url FROM items WHERE item_network = 'exchange-b.local'"
```

| Column | Expected |
|---|---|
| `item_type` | `job_posting_1.0` (A's schema) |
| `role`, `type` | `Tailor`, `Full-time`; `Driver`, `Contract` |
| `manager` | `R***`, `S***` (masks) |
| `has_phone` | `f` (never shared) |
| `item_locations` | Points only, no `label` |
| `item_schema_url` | `https://exchange-a.local/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml` |

A's portal shows the copies at once (step 9).

## 9. Discover on A

### 9.1 API

```bash
curl -s -X POST localhost:2742/api/v1/network/item/discover -H 'Content-Type: application/json' \
  -d '{"item_network":"blue_dot","item_domain":"provider","item_type":"job_posting_1.0","limit":20,"offset":0}' | python3 -m json.tool
```

| Check | Expected |
|---|---|
| `meta.source` | `native_fallback` (read from Postgres) |
| `meta.total` | `2`, plus any job postings A's own employers published |
| Each item | `"item_network": "exchange-b.local"`, `"created_by": "system"`, `role` `Tailor` / `Driver` |

### 9.2 Portal

Open http://localhost:5173/?view=list&domain=provider (signed in or not).

| Check | Expected |
|---|---|
| List | Tailor and Driver postings, newest first, with the note "Showing basic matches — relevance ranking is temporarily unavailable" (no embeddings) |
| Card header | A globe icon; hovering (or tapping) shows `from exchange-b.local` |
| Actions | None on these cards (no apply, connect, share) |
| Filters → Source | "This exchange" and "Other exchanges", without counts |
| Map view | Points near Mysuru; the popup shows the same posting, no actions |
| B's portal (http://localhost:3000/?view=list&domain=provider) | B's own three postings in B's field names |

## 10. Demo script

Slides: `EXCHANGE_DEMO_SLIDES.html`. Links, commands and expected results for each stage: `EXCHANGE_DEMO_CHEATSHEET.md`.


1. Show the two portals side by side: A (http://localhost:5173) for job seekers, B (http://localhost:3000) for employers.
2. On B, open the job postings list: three postings, in B's own schema.
3. Show B's schema and A's schema (`schemas/network.b.json`, `schemas/network.a.json`): the same kind of record, different field names and values. Use the table in `EXCHANGE_DEMO_OVERVIEW.md`.
4. Show the mapping in A's console (**Exchange** → Exchange B **Open** → **Data flow** → **View**) and explain that A's operator wrote, checked and tested it in the editor.
5. Show **Exchange** in both aggregator consoles: A copies B's job postings, approved by B's network admin. **Open** → **History** shows who did what.
6. Run the sync (step 8) and show the log line: two postings accepted, one rejected because it does not fit A's schema.
7. On A, open the Providers tab: B's postings in A's format, with the globe icon. Hover it: "from exchange-b.local".
8. Point out what is not there: no phone, no email, no exact address, only masked names. No actions on another exchange's record.
9. Optional: on B, change a posting and sync again; A shows the change.

## 11. Reset and stop

| Action | Command |
|---|---|
| Remove B's copies from A | `curl -s -X DELETE localhost:3100/v1/exchanges/exchange-b.local/records -H "x-api-key: $A_KEY"` |
| Remove the test postings from B | `sqlB "DELETE FROM items WHERE item_id::text LIKE '19000000-0000-4000-8000-%'"` |
| Stop B (data kept) | `B down` |
| Stop A (data kept) | `docker compose -f docker-compose.exchange.yml down` |
| Start again | Steps 3, 4 and the `up` commands of 5.3. Vault keeps keys in memory: after its container is recreated, repeat step 6 (`exchange-init` publishes again only on a registry and volumes it finds empty; see 11.1). |
| Remove everything, including data | `B down -v` and `docker compose -f docker-compose.exchange.yml down -v` |

### 11.1 Back to before the handshake

Keeps both stacks, their users and records, the Operator users, and B's test postings. Removes the agreements, both registries' entries (with the requests and history) and the published files, so the demo can start again at step 6.

First remove the agreement on both sides: in A's aggregator console, **Exchange** →
Exchange B **Open** → **Remove**, confirm (this also deletes B's copies on A); in B's
aggregator console, Exchange A **Open** → **Remove**, confirm. Then:

```bash
docker stop exchange-a-adapter exchange-b-adapter exchange-a-registry exchange-b-registry
sqlA "DROP DATABASE IF EXISTS registry WITH (FORCE)"
sqlB "DROP DATABASE IF EXISTS registry WITH (FORCE)"
docker start -a exchange-a-registry-dbinit
docker start -a exchange-b-registry-dbinit
for v in signals-dpg_exchange-well-known signals-dpg-b_exchange-well-known; do
  docker run --rm -v $v:/srv alpine sh -c 'rm -rf /srv/.well-known /srv/schemas'
done
docker start exchange-a-registry exchange-b-registry
until [ "$(curl -s -o /dev/null -w '%{http_code}' localhost:8094/health)$(curl -s -o /dev/null -w '%{http_code}' localhost:8095/health)" = 200200 ]; do sleep 3; done
docker start -a exchange-a-init
docker start -a exchange-b-init
docker start exchange-a-adapter exchange-b-adapter
```

`exchange-init` registers and publishes each exchange again (revision 1), as at first start.

**Check:**

| Check | Command | Expected |
|---|---|---|
| Copies gone | `sqlA "SELECT count(*) FROM items WHERE item_network = 'exchange-b.local'"` | `0` |
| Adapters up | `curl -s localhost:8092/health` (B: `8093`) | `"status":"ok"` |

If **Remove** shows an error about the purge, the copies are still on A: see Troubleshooting.

## 12. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| A portal list empty, though the rows are in the database | The API still calls the search service, which has no index without embeddings | `SIGNALS_SEARCH_URL=` (empty) in `.env.search`, then recreate `signals-api` (step 5.3) |
| The map misses copies or new records, the list shows them | The search index has rows from an earlier run with the worker, so the map filters through it | `sqlA "DELETE FROM item_search"` (B: `sqlB`); the map then reads each record's own location |
| **Remove** or **Suspend** shows `purge of … returned …` or `did not answer as signals-search does` | A's signals-search is down, or refuses the Adapter's key (`EXCHANGE_SIGNALS_SEARCH_API_KEY`) | Fix it (steps 1.2, 5.3). Then delete the copies with `HA purge --network-id exchange-b.local` (B: `HB purge --network-id exchange-a.local`); the script needs `EXCHANGE_SIGNALS_SEARCH_URL=http://signals-search-api:3100` in `.env`, or it calls the stub |
| A changed mapping is not used | The change was not saved | In A's console, Exchange B **Open** → **Edit** → **Save mappings**. Each save is a new file, read at once; no restart |
| Running with embeddings instead | Needs 12 GB for Docker | Set `SIGNALS_SEARCH_URL=http://signals-search-api:3100` in `.env.search`; start `tei-embeddings` (B: `signals-b-tei-embeddings`) and wait for `Ready`, then the workers; recreate `signals-api`. An embedding server that keeps restarting (`docker inspect <name> -f '{{.RestartCount}}'` grows) means too little memory |
| `https://exchange-a.local/…` does not open in the browser | `exchange-a.local` is a name inside Docker only | Use https://localhost:8443/… (B: 8444) |
| Browser warns about the certificate | The front doors use a local certificate | Continue past the warning |
| `401` from search, or the sync log shows `401` | Wrong key in `.env.search` or `EXCHANGE_SIGNALS_SEARCH_API_KEY` | Check step 1 values; recreate the service (step 5.3) |
| `FORBIDDEN_CALLER` from search | `EXCHANGE_ADAPTER_USER_ID` is not that stack's `exchange-adapter` user | Redo step 5.2; recreate search |
| `apikey: (existing …)` in step 5.1 | The stack was seeded before, with another key | `sqlA "DELETE FROM apikey WHERE user_id = (SELECT id FROM \"user\" WHERE email = 'exchange-adapter-svc@signals.local')"` (B: `sqlB`), then repeat 5.1 |
| **Approve** or the answer on A fails: "is the one we hold, with different contents" | The other exchange's documents changed without a new revision (published with the Release 1 script) | Its network admin **Publish**es again in the console, which always takes the next revision |
| **Send request** disabled, or refused with "has no item schema … name a mapping target" | No **Our schema** chosen for the pack (step 6.6) | Choose **Our schema** and paste the mapping |
| **Send request** refused: "The mapping does not check" | The pasted mapping has errors | Fix the lines listed, **Check** again |
| Not published after the first start: **Connect** disabled | `exchange-init` has not finished or failed | `docker logs exchange-a-init` (B: `exchange-b-init`); fix the cause, `docker start -a exchange-a-init`, or **Publish** in **This exchange** |
| The sync copies nothing, log shows `not served` or `502` | The agreement names a schema the other exchange no longer serves | **Publish** both again (6.3), **Remove** in both consoles, then connect and approve again (6.6, 6.7) |
| `pull access denied` for signals-search | The local image is arm64 and compose asks for amd64 | `SEARCH_PLATFORM=linux/arm64` in `.env` |
| A or B still runs the published images | Image variables missing from `.env` | Step 1.2, then recreate with `--force-recreate` |
| Handshake fails after a Docker restart | Vault (dev mode) lost its keys | Repeat step 6 |
| No **Exchange** in the aggregator menu | aggregator was started without its Adapter, or the user is not the network admin | Step 6.1; sign in as the network admin (6.2) |
| An Exchange action shows that the Adapter refused the token | The Adapter's `operatorApi` `issuer` or `jwksUrl` does not match realm `aggregator` | Check `deploy/exchange/config/exchange-a.yaml` (B: `exchange-b.yaml`), then `docker restart exchange-a-adapter` |
| A request shows a delivery error under **Requests** | The other exchange's front door was down | **Resend** once it is up |
| `signals-api` keeps restarting: `SIGNALS_PII_KEY must be base64-encoded 32 bytes` | The `.env.example` placeholders were not replaced | Step 1.2 (the `sed` line), then the `up -d` of step 3 again |
| Keycloak unhealthy: `Value too long for column "DESCRIPTION CHARACTER VARYING(255)"` | A client `description` in `infra/keycloak/realms/bluedots-realm.json` is longer than Keycloak allows | Keep every `description` at 255 characters or fewer, then `docker rm -f signals-keycloak` and the `up -d` of step 3 again |
| `port is already allocated` for 8080 | Something else on the machine uses Keycloak's port | `KEYCLOAK_PORT=8181` and `KEYCLOAK_BASE_URL=http://localhost:8181` in `.env` (any free port) |

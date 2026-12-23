# Exchange demo cheat sheet

Links, commands and expected results for each stage of the demo. The slides are
`EXCHANGE_DEMO_SLIDES.html` in this folder; the full setup is
`EXCHANGE_DEMO_RUNBOOK.md`.

This setup runs without embedding servers: both portals read straight from
Postgres. Lists are newest first, and A's list shows the note "Showing basic
matches — relevance ranking is temporarily unavailable".

## At a glance

| | Instance A | Instance B |
|---|---|---|
| Role in the demo | Job seekers and employers; shows B's job postings as copies next to its own | Employers; publishes job postings |
| Exchange id | `exchange-a.local` | `exchange-b.local` |
| Portal | http://localhost:5173 | http://localhost:3000 |
| Job postings list | http://localhost:5173/?view=list&domain=provider | http://localhost:3000/?view=list&domain=provider |
| Front door (published documents) | https://localhost:8443 | https://localhost:8444 |
| Exchange Adapter | http://localhost:8092 | http://localhost:8093 |
| Exchange console (aggregator, network admin) | http://localhost:4100/console/exchange | http://localhost:4101/console/exchange |
| Mail (sign-in codes) | http://localhost:8025 | http://localhost:8026 |
| Database container | `signals-postgres` | `signals-b-postgres` |
| Job posting schema | `job_posting_1.0`: A's own postings and the copies from B | `job_posting_2.0`: what B's employers publish |

The browser warns about the local certificate on 8443 and 8444 the first time; continue.

| Sign-in | Instance | Email | Profile | Code from |
|---|---|---|---|---|
| Job seeker | A, http://localhost:5173 | `test-seeker-1@example.in` | Asha Kumari, 24, Mysuru, interested in Tailor, Full-time | http://localhost:8025 |
| Employers | A | `test-provider-1@example.in`, `test-provider-2@example.in`, `test-provider-3@example.in` | A's 3 job postings | http://localhost:8025 |
| Employers | B, http://localhost:3000 | `test-provider-1-b@example.in`, `test-provider-2-b@example.in` | B's job postings | http://localhost:8026 |
| Network admin | A's aggregator, http://localhost:4100 | `netadmin@exchange-a.local` | Connects A to B | http://localhost:8025 |
| Network admin | B's aggregator, http://localhost:4101 | `netadmin@exchange-b.local` | Approves A's request | http://localhost:8026 |

Sign-in steps on either portal: **Existing user — Sign in** → enter the email → **Continue** → read the 6-digit code ("Your verification code") in that instance's Mailpit and type it; it signs in by itself. The aggregator console works the same way: **Existing user — Sign in** → email → **Continue** → code. It runs only when started (runbook step 6.3).

### Terminal setup: two tabs, one per instance

Open two terminal tabs and name them **A** and **B**. Each tab gets the same
short commands (`H` for register and publish, `SQL` for its database), pointing at its
own instance, so the two tabs read like two operators.

**Tab A** (instance A, `exchange-a.local`):

```bash
cd <parent>/signals-dpg/local-setup
export EXCHANGE_ADAPTER_DIR=../../bluedots-exchange/exchange-adapter
H()    { docker compose -f docker-compose.exchange.yml run --rm --no-deps -T exchange-handshake "$@" 2>&1 | grep -vE '^ ?(Container|Network|Volume)|^$|"command"'; }
SQL()  { docker exec signals-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1"; }
SYNC() { curl -s -X POST localhost:8092/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-b.local"}' -w ' %{http_code}\n'; }
LOG()  { docker logs exchange-a-adapter 2>&1 | grep -E 'record rejected|exchange synced' | tail -${1:-2}; }
RA()   { docker restart exchange-a-adapter >/dev/null && until curl -sf localhost:8092/health >/dev/null; do sleep 1; done && echo "exchange-a-adapter restarted" && sleep 6 && LOG; }
```

**Tab B** (instance B, `exchange-b.local`):

```bash
cd <parent>/signals-dpg/local-setup
export EXCHANGE_ADAPTER_DIR=../../bluedots-exchange/exchange-adapter
H()    { docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml run --rm --no-deps -T exchange-handshake "$@" 2>&1 | grep -vE '^ ?(Container|Network|Volume)|^$|"command"'; }
SQL()  { docker exec signals-b-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1"; }
```

### Before the demo

| Check | Command | Expected |
|---|---|---|
| Both Adapters up | Tab A: `curl -s localhost:8092/health`; tab B: `curl -s localhost:8093/health` | `"status":"ok"` twice |
| No agreements yet | **Exchange** in each aggregator console | "No other exchange is connected. Use Connect to add one.": the demo starts with the handshake |
| Nothing published yet | `curl -sk -o /dev/null -w '%{http_code}\n' https://localhost:8443/.well-known/exchange` (and 8444) | `404` |
| A's job postings | http://localhost:5173/?view=list&domain=provider | A's own 3: Agarwal Data Services 3, Test Data Services, Test Data Services 2 |
| B's job postings | http://localhost:3000/?view=list&domain=provider | B's 4: Tailor, Driver, Nurse (Mysuru Hospital), Nurse (Test Company 1) |
| A's job seekers | http://localhost:5173/?view=list&domain=seeker | 1 profile: Asha Kumari |

## Stage 1: Schemas

| What | Link |
|---|---|
| B's job posting schema (`job_posting_2.0`), shown in the browser | http://localhost:2743/api/v1/network/schema/blue_dot/provider/job_posting_2.0 |
| A's job posting schema (`job_posting_1.0`), shown in the browser | http://localhost:2742/api/v1/network/schema/blue_dot/provider/job_posting_1.0 |
| Both, as other exchanges fetch them (the browser downloads these) | https://localhost:8444/schemas/blue_dot/provider/job_posting_2.0/attributes.yaml and https://localhost:8443/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml |
| Source files | `local-setup/schemas/network.b.json` and `network.a.json` |
| What B offers to other exchanges | https://localhost:8444/.well-known/schema-packs.json |
| What A offers | https://localhost:8443/.well-known/schema-packs.json |

| Expected | |
|---|---|
| B offers | `job_posting_2.0` only |
| A offers | `profile_1.0` and `job_posting_1.0`: the schemas A serves. It never offers the copies it holds from B |

## Stage 2: Transformation

| What | Link |
|---|---|
| The mapping file, as A serves it (the browser downloads it) | https://localhost:8443/mappings/exchange-b.local/job_posting_2.0.yaml |
| In the repository | `exchange-adapter/deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0.yaml` |

| B (`job_posting_2.0`) | A (`job_posting_1.0`) | Conversion | On screen |
|---|---|---|---|
| `employmentType`: `FULL_TIME` … | `natureOfJob`: `Full-time` … | Renamed, each value converted | Employment Type: FULL_TIME → Nature of Job: Full-time |
| `sector`: `GOVERNMENT` / `PRIVATE` | `isGovernmentJob`: `true` / `false` | Value list → yes/no | Sector: PRIVATE → Government Job: No |
| `salary`: `{min, max, currency}` | `salaryMin`, `salaryMax` | Object split; currency dropped | One field → two fields |
| `contactPhone`, `contactEmail` | `hiringManagerPhoneNumber`, `hiringManagerEmail` | Held back by B in this version | Mask on B → not shown on A |
| `employerName`, `jobRole`, `numberOfOpenings`, `externalJobId` | `jobProviderName`, `role`, `positions`, `ncsJobId` | Renamed | Same labels |
| `workLocation`, `contactPersonName` (private) | `jobProviderLocation`, `hiringManagerName` | Renamed; arrive as masks (`M***`) | Same labels |

| Mapping part | Lines | What it does |
|---|---|---|
| `required` | 11–15 | Skip a posting with no `item_state` or no `jobRole` |
| `$renamed` | 19–20 | B's fields that change; every other field is copied as it is |
| `$types` | 21–23 | Employment type values, B → A |
| Field list | 28–39 | Renames, salary split, `isGovernmentJob` from `sector` |

A value missing from `$types` gives no `natureOfJob`, which A requires, so A rejects that posting. The mapping leaves out B's `APPRENTICESHIP` on purpose: stage 6 fixes it.

## Stage 3: Handshake

Steps 1 to 4 are scripts each exchange runs for itself; steps 5 to 9 are in the
two aggregator consoles. Run each step where shown, in this order.

| # | Where | Do | Expected |
|---|---|---|---|
| 1 | Tab A | `H register` | `exchange-a.local is already registered` and its signing key id (first time: `registered exchange-a.local`) |
| 2 | Tab B | `H register` | `exchange-b.local is already registered` (first time: `registered exchange-b.local`) |
| 3 | Tab A | `H publish --projection-ttl 7200` | `exchange-a.local: descriptor written at revision <n>`, `packs … (2)` |
| 4 | Tab B | `H publish --projection-ttl 7200` | `exchange-b.local: descriptor written at revision <n>`, `packs … (1)` |
| 5 | A's aggregator console | **Connect** → `exchange-b.local` → **Check** | Exchange B, status Active, its key fingerprint, one pack: `blue_dot/provider/job_posting_2.0` |
| 6 | A's aggregator console | Tick the pack → **Send request** | Refused: `… this exchange's network has no item schema blue_dot/provider/job_posting_2.0; name a mapping target` |
| 7 | A's aggregator console | **Our schema**: `blue_dot/provider/job_posting_1.0`; **Mapping file**: `https://exchange-a.local/mappings/exchange-b.local/job_posting_2.0.yaml` → **Send request** | **Requests** lists `exchange-b.local`, Sent, Pending, Delivered |
| 8 | B's aggregator console | **Requests** → **Approve** | **Waiting for your approval**: from `exchange-a.local`, asks for `blue_dot/provider/job_posting_2.0`; after Approve: Received, Granted |
| 9 | Both aggregator consoles | **Exchange** | A: Exchange B Active, we copy `job_posting_2.0`; B: Exchange A Active, it copies `job_posting_2.0` |

| Step | What it does |
|---|---|
| Register | Adds this exchange and its public signing key to its own registry |
| Publish | Signs and publishes its identity, keys and the schemas it offers |
| Check | Fetches the other exchange's signed documents and verifies the signature |
| Send request | A asks B for its job postings, with the mapping to A's schema; signed by A |
| Approve | B lets A copy them and tells A; nothing flows before this |

| Show | Link or place |
|---|---|
| B's signed identity document | https://localhost:8444/.well-known/exchange |
| B's public keys | https://localhost:8444/.well-known/jwks.json |
| A's identity document | https://localhost:8443/.well-known/exchange |
| Agreements | **Exchange** in each aggregator console |
| Who did what | A's aggregator console: **Exchange** → **Open** → **History** |

## Stage 4: Create a posting on B, then sync

### Create the posting on B's portal

| # | Action |
|---|---|
| 1 | Open http://localhost:3000/auth/login → **Existing user — Sign in** |
| 2 | Enter `test-provider-2-b@example.in` → **Continue** |
| 3 | Open http://localhost:8026, read the 6-digit code, enter it; it signs in by itself |
| 4 | Click **Create Profile** (top bar) |
| 5 | Fill the fields below, tick **I agree**, click **Save & publish** |

| Field | Example | Note |
|---|---|---|
| Company Name | Mandya Electricals | Required |
| Job Location | Type `Mysuru`, pick **Mysuru, Karnataka, 570001, India** | Required |
| Role | Electrician | Required |
| Open Positions | 5 | Required |
| Employment Type | FULL_TIME | Required. Not APPRENTICESHIP: A rejects it until stage 6 |
| Hiring Manager Name | Kavya Rao | Required; stored and shared as `K***` |
| Hiring Manager Mobile Number | 9876501234 | Required; never shared |
| Hiring Manager Email | kavya@example.in | Never shared |
| Annual Salary: Minimum, Maximum | 150000, 210000 | Shown on A as two fields |
| Sector | PRIVATE | Shown on A as Government Job: No |

**Check:** B's portal lands on the list with one more listing.

### Sync

In this local setup A syncs from B every 5 seconds by itself, so `SYNC` is optional. In tab A:

```bash
SYNC        # 202; a 409 means a sync is running: wait a few seconds and repeat
LOG         # the latest sync result
```

| Sync | Expected `LOG` line ends |
|---|---|
| First sync after the handshake | `accepted=3 unchanged=0 deleted=0 rejected=1` |
| After creating a posting on B | `accepted=1 unchanged=3 deleted=0 rejected=1` |

| Count | Meaning |
|---|---|
| `accepted` | Postings converted and stored on A: Tailor, Driver, Test Company 1, then the new one |
| `unchanged` | Postings A already holds |
| `rejected=1` | Nurse, Mysuru Hospital: `reason=SCHEMA_INVALID fields=[natureOfJob: required]` |

A change on B shows on A within about 10 seconds: sync every 5 seconds, then A's list and map cache of 5 seconds. Reload the portal page to see it: the portal keeps a list or map it has already shown for 90 seconds.

| Local timing (for the demo) | Value | Where |
|---|---|---|
| Sync from B | Every 5 s | `exchange-adapter/deploy/exchange/config/exchange-a.yaml`: `federationRefreshSeconds`, `catalogIntervalSeconds` |
| Adapter's registry cache (agreements, keys) | 5 s | Same file: `cacheTTL` |
| List and map cache on A and B | 5 s | `local-setup/schemas/network.a.json`, `network.b.json`: `minimum_cache_ttl_seconds` |
| Mapping file cache | 1 hour (not configurable) | A new file name is used immediately (stage 6); after changing a file in place: `RA` in tab A |

### What A stored

In tab A:

```bash
SQL "SELECT item_state->>'role' AS role, item_state->>'jobProviderName' AS company, item_state->>'natureOfJob' AS type, item_state->>'salaryMin' AS min, item_state->>'hiringManagerName' AS manager, item_state ? 'hiringManagerPhoneNumber' AS has_phone FROM items WHERE item_network='exchange-b.local'"
```

**Check:** the new row with `Full-time`, `150000`, `K***` and `has_phone` `f`.

## Stage 5: Discover on A

Open http://localhost:5173/?view=list&domain=provider (no sign-in needed).

| Check | Expected |
|---|---|
| List | B's copies and A's own 3 postings, newest first; the new posting at the top |
| Card | Nature of Job: Full-time, Government Job: No, Job Location: `M***` |
| Globe icon | Only on B's copies. Hover: **from exchange-b.local**. A's own postings have none |
| Actions | None on B's copies |
| Not there | Nurse, Mysuru Hospital (rejected); phone and email on every card |
| Map view | Points near Mysuru |
| Compare with B | The same posting on http://localhost:3000/?view=list&domain=provider: Employment Type FULL_TIME, Sector PRIVATE |

Optional, in tab A:

```bash
curl -s -X POST localhost:2742/api/v1/network/item/discover -H 'Content-Type: application/json' \
  -d '{"item_network":"blue_dot","item_domain":"provider","item_type":"job_posting_1.0","limit":10}' | python3 -m json.tool | head -40
```

**Check:** `"source": "native_fallback"`; `"total"` 6 after the first sync (B's 3 and A's 3), 7 after the new posting; B's have `"item_network": "exchange-b.local"`, A's `"blue_dot"`.

## Stage 6: Fix the mapping and apply it again

Nurse, Mysuru Hospital was rejected: its employment type `APPRENTICESHIP` is valid on B, but the mapping leaves it out. `job_posting_2.0_v2.yaml` is the same mapping with `APPRENTICESHIP` added. A uses a new file name immediately, so no restart is needed.

| What | Link |
|---|---|
| The fixed mapping, as A serves it (the browser downloads it) | https://localhost:8443/mappings/exchange-b.local/job_posting_2.0_v2.yaml |
| The difference (the `$types` line and the header comment) | In the exchange-adapter folder: `diff deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0{,_v2}.yaml` |

In A's aggregator console: **Exchange** → Exchange B **Open** → **Change mappings** →
**Mapping file**: `https://exchange-a.local/mappings/exchange-b.local/job_posting_2.0_v2.yaml`
→ **Save mappings**. Then in tab A:

```bash
SYNC; sleep 10; LOG 3
```

| Check | Expected |
|---|---|
| Console | "Mappings saved."; **Mappings** shows `…/job_posting_2.0_v2.yaml`; **History** shows `mappings` by `netadmin@exchange-a.local` |
| `LOG 3` | One line with `accepted=1 … rejected=0` (the automatic 5-second sync may apply it before `SYNC`, which then shows `unchanged`) |
| A's list | Nurse, Mysuru Hospital with Nature of Job: Apprenticeship and the globe icon |

## After the demo

Remove the posting created in stage 4 (change the company name if you used another):

```bash
# tab B
SQL "DELETE FROM items WHERE item_state->>'employerName'='Mandya Electricals'"
# tab A
SYNC; sleep 10; LOG 1          # deleted=1: A removes its copy too
```

Put the original mapping back, so the next demo starts with the rejection again.
In A's aggregator console: **Change mappings** → **Mapping file**:
`https://exchange-a.local/mappings/exchange-b.local/job_posting_2.0.yaml` → **Save mappings**.
Then in tab A:

```bash
SYNC; sleep 10; LOG 6          # record rejected … natureOfJob: required, and one line with deleted=1 rejected=1
```

To start the next demo from before the handshake instead: runbook step 11.1.

## If something goes wrong

| Symptom | Fix |
|---|---|
| `SYNC` answers `409` | A sync is running; wait a few seconds and repeat |
| No sign-in code in Mailpit | Use B's Mailpit (8026), not A's (8025); refresh |
| A's list or map doesn't show a change | Check `LOG` shows it was accepted; reload the page (the portal keeps a shown list for 90 seconds) |
| An Adapter fails to start after a Docker restart | Vault lost its keys: repeat the handshake (runbook step 6) |

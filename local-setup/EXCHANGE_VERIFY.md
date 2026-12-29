# Verify two connected exchanges locally

Checks the exchange layer between two local Blue Dots stacks: the handshake,
signed messages, suspend, re-admit and remove (R1.2), records shared across
exchanges through signals-search (R1.3), the sync job that copies them (R1.4),
and actions with consent, status, contact and encryption between exchanges
(R2.1–R2.5, steps 32–45).

| Stack | Compose project | Exchange | Front door |
|---|---|---|---|
| A | `signals-dpg` | `exchange-a.local` | `https://exchange-a.local`, host port `8443` |
| B | `signals-dpg-b` | `exchange-b.local` | `https://exchange-b.local`, host port `8444` |

```mermaid
sequenceDiagram
  participant A as Exchange A
  participant B as Exchange B
  Note over A: 2–3. exchange-init: register, publish
  Note over B: 2–3. exchange-init: register, publish
  A->>B: 5–6. verify, admit B
  B->>A: 5–6. verify, admit A
  A->>B: 8. signed discover
  B->>A: on_discover signed by B
```

## Before you start

| Need | Where it is set up |
|---|---|
| Both stacks running | `LOCAL_SETUP.md` §8.1 |
| For steps 12–16: signals-search on both stacks, the `exchange-adapter` Keycloak client on both stacks, Keycloak and Mailpit on A | `LOCAL_SETUP.md` §8.4, Adapter token |
| For steps 17–21: the above, and `EXCHANGE_ADAPTER_CLIENT_SECRET` in `.env` | `LOCAL_SETUP.md` §8.4, Sync |
| For steps 32–45: the above, `EXCHANGE_ACTIONS_ENABLED=true` for signals-api, and each stack's web app on its API front | Steps 32–33 |

Run every command from `signals-dpg/local-setup`, in one terminal: the
shortcuts in step 1 exist only in the shell that defines them.

## 1. Shortcuts

The handshake is run by `handshake.py`, each exchange's operator tool, in the
`exchange-handshake` container of its stack. Each command starts the container,
runs once and removes it. `handshake.py` uses its own stack's Vault, registry
and signals API, and reaches the other exchange only through that exchange's
front door.

```bash
# B <compose args>: a compose command for stack B
B() { docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml "$@"; }

# HA <command>: run handshake.py as exchange A
HA() { docker compose -f docker-compose.exchange.yml run --rm exchange-handshake "$@"; }

# HB <command>: run handshake.py as exchange B
HB() { B run --rm exchange-handshake "$@"; }
```

Defining them runs nothing. `"$@"` is replaced by the words after the shortcut,
so always call them with a command: `HA list`, not `HA`.

| Command | What it does |
|---|---|
| `init` | Run by the `exchange-init` container at first start: `register`, then `publish` once (steps 2 and 3) |
| `register` | Recovery only. Adds this exchange to its own registry: its id, its public signing key (from Vault) and one schema row per item schema signals serves |
| `publish` | Recovery, or a republish (also the **Publish** button of the aggregator console). Signs and writes what the front door serves: descriptor, public keys, schema list and the schemas |
| `verify` | Fetches the other exchange's documents and checks them; changes nothing |
| `admit` | Approves the other exchange in this registry, one direction per run |
| `list` | Shows the exchanges this registry trusts |
| `suspend` | Withdraws one direction; with none left, the other exchange's messages are rejected |
| `remove` | Deletes the other exchange from this registry |
| `refresh` | Re-reads an admitted exchange's documents, e.g. after a key change |

Every command prints one JSON line with its `result`, and appends it to
`/var/log/exchange/handshake.log` in the stack's `exchange-handshake-log` volume.

Each step below shows the shortcut and the same command in full.

## 2. Registered at first start

Nothing to run. The `exchange-init` container of each stack registers its
exchange (its entry, public keys and one schema row per item schema signals
serves) when the stack first starts, then exits. It waits for the registry and
for signals-api, and is retried on failure.

```bash
docker logs exchange-a-init
docker logs exchange-b-init
```

Expected on the first start (A; B shows `exchange-b.local`):

```
registered exchange-a.local
  signing key id 1-<uuid>
  bluedots:blue_dot.provider.job_posting_1.0: https://exchange-a.local/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml
  bluedots:blue_dot.seeker.profile_1.0: https://exchange-a.local/schemas/blue_dot/seeker/profile_1.0/attributes.yaml
```

On a later start the log shows `exchange-a.local is already registered` and
`… already present` lines. `HA register` by hand does the same and adds
nothing; it is for recovery only.

## 3. Published at first start

The same container then signs each exchange's descriptor with its Vault key and
writes the files its front door serves, once, with projection TTL
`EXCHANGE_PROJECTION_TTL` (default 7200). Same logs:

```
exchange-a.local: descriptor written at revision 1
  descriptor  /srv/pub/.well-known/exchange
  keys        /srv/pub/.well-known/jwks.json
  packs       /srv/pub/.well-known/schema-packs.json (2)
  key         1-<uuid>
```

On a later start: `exchange-a.local is already published at revision 1; nothing
to do`, so a restart never raises the revision. Each log ends with a JSON line
whose `command` is `init` and `result` is `ok`.

To publish again (a schema added, another TTL): **Publish** in the aggregator
console (**Exchange** → **This exchange**), or `HA publish` / `HB publish`. Each
raises the revision by one.

## 4. Look at what an exchange publishes (optional)

What the other exchange fetches in steps 5 and 6, seen from your machine:

```bash
# Copy the shared CA out of its volume, so curl can check the front door's certificate
docker run --rm -v bluedots-exchange-tls:/tls:ro alpine:3.20 cat /tls/ca/ca.crt > /tmp/bluedots-ca.crt

# A's signed descriptor; --resolve sends exchange-a.local to A's front door port on this machine
curl -s --cacert /tmp/bluedots-ca.crt --resolve exchange-a.local:8443:127.0.0.1 \
  https://exchange-a.local:8443/.well-known/exchange

# The list of schemas A publishes, and one schema
curl -s --cacert /tmp/bluedots-ca.crt --resolve exchange-a.local:8443:127.0.0.1 \
  https://exchange-a.local:8443/.well-known/schema-packs.json
curl -s --cacert /tmp/bluedots-ca.crt --resolve exchange-a.local:8443:127.0.0.1 \
  https://exchange-a.local:8443/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml
```

For B: replace `exchange-a.local:8443` with `exchange-b.local:8444` in both places
on each line.

## 5. Verify the other exchange

Each side fetches the other's documents and checks the signature and status.
Nothing is written.

```bash
HA verify --network-id exchange-b.local     # A checks B
HB verify --network-id exchange-a.local     # B checks A
```

In full:

```bash
docker compose -f docker-compose.exchange.yml run --rm exchange-handshake verify --network-id exchange-b.local
docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml run --rm exchange-handshake verify --network-id exchange-a.local
```

Expected (A checking B):

```
verified exchange-b.local at revision 1, status Active
  discovery  https://exchange-b.local/discover
  keys       1 published
  packs      2 at https://exchange-b.local/.well-known/schema-packs.json
    https://exchange-b.local/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml
    https://exchange-b.local/schemas/blue_dot/seeker/profile_1.0/attributes.yaml
```

## 6. Admit each other

`admit` is the approval: each Operator decides, in their own registry, to trust
the other exchange. A connection works only after both sides have admitted each
other. Each run records one direction:

| Direction | Meaning, run on A for B |
|---|---|
| `source` | A may copy B's records (used by the sync job, R1.4) |
| `requester` | B may send A requests for A's records |

`--schema-packs all` covers every item type the other side publishes today; list
pack URLs, comma-separated, to cover fewer.

### 6.1 A admits B

```bash
HA admit --network-id exchange-b.local --direction source    --schema-packs all
HA admit --network-id exchange-b.local --direction requester --schema-packs all
```

In full:

```bash
docker compose -f docker-compose.exchange.yml run --rm exchange-handshake admit --network-id exchange-b.local --direction source --schema-packs all
docker compose -f docker-compose.exchange.yml run --rm exchange-handshake admit --network-id exchange-b.local --direction requester --schema-packs all
```

Expected:

```
all: 2 pack(s) exchange-b.local publishes today
admitted exchange-b.local as source at revision 1, covering 2 pack(s); filed under 1-<uuid>
all: 2 pack(s) exchange-b.local publishes today
admitted exchange-b.local as requester at revision 1, covering 2 pack(s); filed under 1-<uuid>
```

### 6.2 B admits A

```bash
HB admit --network-id exchange-a.local --direction source    --schema-packs all
HB admit --network-id exchange-a.local --direction requester --schema-packs all
```

In full:

```bash
docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml run --rm exchange-handshake admit --network-id exchange-a.local --direction source --schema-packs all
docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml run --rm exchange-handshake admit --network-id exchange-a.local --direction requester --schema-packs all
```

## 7. Check the connection

```bash
HA list     # exchanges A trusts
HB list     # exchanges B trusts
```

In full:

```bash
docker compose -f docker-compose.exchange.yml run --rm exchange-handshake list
docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml run --rm exchange-handshake list
```

Expected:

```
exchange-b.local	active	source,requester      (HA list)
exchange-a.local	active	source,requester      (HB list)
```

Everything A's registry holds about B (entry, signing key, agreement):

```bash
curl -s -X POST localhost:8094/api/v1/Participant/search -H 'Content-Type: application/json' \
  -d '{"filters":{"participantId":{"eq":"exchange-b.local"}}}'
```

## 8. Send signed messages

Wait one minute after step 6: each adapter caches registry lookups for 60 seconds.

A to B:

```bash
# A sample discover from A to B, asking for job postings
J=${EXCHANGE_ADAPTER_DIR:-../../exchange-adapter}/deploy/exchange/test/discover-a-to-b.json

# Give it to A's adapter; A signs it and sends it to https://exchange-b.local/discover
curl -s -X POST localhost:8092/exchange/v1/caller/discover -H 'Content-Type: application/json' -d @$J
```

Expected: an answer signed by B, with `"action":"on_discover"` in `context` and
B's live job postings in `message.items` (`"items":[]` while B has none). B
checked A's signature against A's entry in B's registry and the pack against
its agreement with A, then answered from B's signals-search (step 18).

| Where | Command | Shows |
|---|---|---|
| B's front door | `docker logs exchange-b-edge \| grep discover` | The call from A |
| B's answer | `docker logs exchange-b-adapter \| grep exchangeSync` | `answered a sync for blue_dot/provider/job_posting_1.0` |

B to A:

```bash
# Same message with the two exchange ids swapped
sed -e 's/exchange-a\.local/X/g' -e 's/exchange-b\.local/exchange-a.local/g' -e 's/X/exchange-b.local/g' $J > /tmp/b-to-a.json

# Give it to B's adapter; B signs it and sends it to https://exchange-a.local/discover
curl -s -X POST localhost:8093/exchange/v1/caller/discover -H 'Content-Type: application/json' -d @/tmp/b-to-a.json
```

## 9. Suspend, re-admit and remove

Each row changes B's decision about A, then checks it by sending the A to B
message from step 8 again. Wait one minute after each change (the 60-second
cache).

| Row | Command (run on B) | A to B message gets |
|---|---|---|
| 1. Suspend A | `HB suspend --network-id exchange-a.local --direction requester`, then `HB suspend --network-id exchange-a.local --direction source` | `NACK`, `AUT_KEY_EXPIRED_OR_REVOKED`. B also purges A's copied records: `docker logs exchange-b-stub-upstream \| grep DELETE` |
| 2. Admit A again | Both `HB admit` lines of step 6.2 | The `on_discover` answer of step 8 |
| 3. Narrow the agreement | `HB admit --network-id exchange-a.local --direction requester --schema-packs https://exchange-b.local/schemas/blue_dot/seeker/profile_1.0/attributes.yaml` | `AUT_UNAUTHORIZED_ACTION`: A asks for job postings, now outside the agreement |
| 4. Remove A | `HB remove --network-id exchange-a.local` | `AUT_SUBSCRIBER_NOT_FOUND`; purge as in row 1 |
| 5. Back to connected | Both `HB admit` lines of step 6.2 | The `on_discover` answer of step 8 |

In full, replace `HB` with
`docker compose -p signals-dpg-b --env-file .env --env-file stack-b.env -f docker-compose.exchange.yml run --rm exchange-handshake`.

## 10. Record a schema mapping (optional)

Both stacks serve the same signals schemas, so no mapping is needed here. The
normal route is the aggregator console: **Exchange** → **Connect**, where the
mapping is written in the editor, checked and tested, and saved on the front door
as a new file (`exchange-adapter/docs/exchange/OPERATOR-CONSOLE.md`). The
Release 1 route below is for recovery. To record one by hand, place a JSONata mapping file (`jsonmapper` format) in
`exchange-adapter/deploy/exchange/mappings/exchange-a.local/`, then admit B as a
source again with `--map <B's schema> <A's schema> <mapping file URL>`:

```bash
HA admit --network-id exchange-b.local --direction source --schema-packs all \
  --map https://exchange-b.local/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml \
        https://exchange-a.local/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml \
        https://exchange-a.local/mappings/exchange-b.local/job_posting_1.0.yaml
```

The registry search in step 7 then shows `schemaMappings` under
`federationRole.source`. The mapping is recorded only; the sync job applies it
(R1.4).

## 11. All handshake checks in one run

`run.sh` repeats steps 2 to 10 by itself, in both stacks. It then signs test
messages as A, with A's key from A's Vault, and sends them to B's adapter. It
checks the ACK and each rejection: tampered, unsigned, expired, unknown key,
outside the agreement, suspended, removed. It stops at the first failure.

```bash
cd <parent>/exchange-adapter
./deploy/exchange/test/run.sh           # about 5 minutes; ends with "== all checks passed"
QUICK=1 ./deploy/exchange/test/run.sh   # signature checks only
```

## Records across exchanges (signals-search, R1.3)

Steps 12–16 check what R1.3 added to signals-search: the sync discover that
gives another exchange this exchange's shareable records, `/v1/publish` that
stores records copied from another exchange, discover over local records and
copies, and the purge. In R1.3 the adapter does not call these yet; the sync job
in R1.4 will. Here you make the same calls by hand: A is the source, B stores
A's records as copies.

```mermaid
sequenceDiagram
  participant SA as signals-search A
  participant You
  participant SB as signals-search B
  Note over SA: 12. job posting created in A's portal
  You->>SA: 13. sync discover (A's Adapter token)
  SA->>You: A's live records, public fields only
  You->>SB: 14. publish as copies from exchange-a.local
  Note over SB: worker indexes the copies
  You->>SB: 15. discover: B's records + A's copies
  You->>SB: 16. remove A: copies purged
```

Define `tok` in this terminal: `tok A` or `tok B` prints the Adapter's token
from that stack's Keycloak (`LOCAL_SETUP.md` §8.4, Adapter token).

```bash
tok() { curl -s "localhost:$([ "$1" = A ] && echo 8080 || echo 8180)/realms/bluedots/protocol/openid-connect/token" \
  -d grant_type=client_credentials -d client_id=exchange-adapter -d client_secret=exchange-adapter-dev-secret-change-me \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])'; }
```

## 12. Create a job posting in A's portal

| Step | Action |
|---|---|
| 1 | Open http://localhost:5173 (A's portal) and sign in with an email address; the code arrives in Mailpit, http://localhost:8025 |
| 2 | Create a job posting (provider) and publish it, so it is live |

Check that A holds a live job posting:

```bash
docker exec signals-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT item_id, lifecycle_status FROM items WHERE item_type = '"'"'job_posting_1.0'"'"'"'
```

## 13. Sync: read A's shareable records

The call B's sync job makes to A in R1.4. `/v2/discover` answers with a sync
when the caller is A's Adapter (its token); no purpose is sent.

```bash
SYNC='{"context":{"messageId":"m1","networkId":"blue_dot","domain":"provider","itemType":"job_posting_1.0"},
       "message":{"intent":{}}}'
curl -s -X POST localhost:3100/v2/discover -H "Authorization: Bearer $(tok A)" -H 'content-type: application/json' \
  -d "$SYNC" > /tmp/a-sync.json
python3 -m json.tool /tmp/a-sync.json
```

Expected: `message.items` lists A's live job postings (`"item_network":
"blue_dot"`, no `created_by`). `item_state` holds public fields only, for example `role`,
`title`, `positions`, `natureOfJob`, `jobProviderName`. Private fields
(`jobProviderLocation`, the hiring manager's name, phone and email) are not
there.

With B's token instead of A's, the answer is `401 UNAUTHORIZED`: its issuer is
B's Keycloak. An API key, including one A's Adapter held before, gets an
ordinary search, not the sync.

## 14. Publish: store A's records in B as copies

The call B's sync job makes to its own signals-search in R1.4. Only B's Adapter
(its token) may make it.

```bash
# Turn the sync answer into a publish body: copies from exchange-a.local, kept for one hour
python3 - <<'EOF' > /tmp/b-publish.json
import json, uuid
items = json.load(open('/tmp/a-sync.json'))['message']['items']
print(json.dumps({
    'sourceExchangeId': 'exchange-a.local',
    'syncRunId': str(uuid.uuid4()),
    'ttlSeconds': 3600,
    'complete': True,
    'scope': {'item_network': 'blue_dot', 'item_domain': 'provider', 'item_type': 'job_posting_1.0'},
    'records': items}))
EOF

curl -s -X POST localhost:3101/v1/publish -H "Authorization: Bearer $(tok B)" -H 'content-type: application/json' \
  -d @/tmp/b-publish.json
```

Expected: `{"accepted":1,"unchanged":0,"deleted":0,"rejected":[]}` (one per
record). A body naming B itself as `sourceExchangeId` answers
`PUBLISH_FROM_SELF`; a network id such as `blue_dot` answers
`INVALID_EXCHANGE_ID`. A record whose `item_id` B already holds as its own, or
as a copy from another exchange, is listed in `rejected` with `ID_IN_USE`.

The copies in B's database:

```bash
docker exec signals-b-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT item_network, item_id, created_by, expires_at FROM items WHERE item_network = '"'"'exchange-a.local'"'"'"'
```

## 15. Discover on B: local records and A's copies (not yet verified)

B's worker indexes each copy (embedding it) into `item_search`. Wait until the
count matches step 14:

```bash
docker exec signals-b-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT count(*) FROM item_search WHERE item_network = '"'"'exchange-a.local'"'"'"'
```

Then discover as a user search would:

```bash
curl -s -X POST localhost:3101/v2/discover -H "x-api-key: $SEARCH_KEY_B" -H 'content-type: application/json' -d '{
  "context":{"messageId":"m2","networkId":"blue_dot","domain":"provider","itemType":"job_posting_1.0"},
  "message":{"intent":{}}}' | python3 -m json.tool
```

`$SEARCH_KEY_B` is any API key of stack B (for example signals-dpg's
`SIGNALS_SEARCH_API_KEY`); with B's Adapter token the answer is B's own sync
instead.

Expected: A's job posting in `message.items` as B stores it,
`"item_network": "exchange-a.local"` and `"created_by": "system"`, and
`meta.totalOther` counting A's copies (`totalLocal`: B's own records). Add
`"exchangeScope": "local"` to `intent` for B's own records only, or `"other"` for
the copies only; `totalLocal` and `totalOther` keep counting both. The same body
on `/v1/search` returns B's own records only.

## 16. Purge: remove A on B deletes A's copies

`remove` and `suspend --direction source` purge the other exchange's copies.
Point B's handshake at B's signals-search for this command; it sends the purge
with B's Adapter token:

```bash
export EXCHANGE_SIGNALS_SEARCH_URL=http://signals-search-api:3100    # B's search, inside stack B
HB remove --network-id exchange-a.local          # prints: purged exchange-a.local's records in signals-search
unset EXCHANGE_SIGNALS_SEARCH_URL

docker exec signals-b-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT count(*) FROM items WHERE item_network = '"'"'exchange-a.local'"'"'"'
# 0  (the partition i_p_exchangealocal is dropped)
```

The purge endpoint on its own: `curl -s -X DELETE
localhost:3101/v1/exchanges/exchange-a.local/records -H "Authorization: Bearer $(tok B)"`
answers `{"deleted":<n>}`.

Connect B to A again afterwards: both `HB admit` lines of step 6.2.

## Sync between exchanges (R1.4)

Steps 17–21 check the sync job. Each Adapter copies the other exchange's live
records into its own signals-search, every 15 minutes, or at once on request.
A is the source and B stores A's records as copies.

```mermaid
sequenceDiagram
  participant SB as signals-search B
  participant AB as Adapter B
  participant AA as Adapter A
  participant SA as signals-search A
  Note over SA: 17. job posting created in A's portal
  AB->>AA: 18–19. signed discover, a page at a time
  AA->>SA: sync discover (A's token)
  SA->>AA: A's live records, public fields only
  AA->>AB: on_discover signed by A
  AB->>SB: publish each page, then complete (B's token)
  Note over SB: 20. copies in items, under exchange-a.local
  Note over SB: 21. a withdrawn posting is deleted
```

Shortcuts for these steps, in the same terminal as step 1 (and `tok` from
before step 12):

```bash
# sqlA / sqlB "<query>": SQL on stack A's or B's database
sqlA() { docker exec signals-postgres   sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1"; }
sqlB() { docker exec signals-b-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1"; }
```

## 17. Create a job posting in A's portal

As in step 12: sign in at http://localhost:5173 (code in Mailpit,
http://localhost:8025), create a job posting and publish it.

```bash
sqlA "SELECT item_id, lifecycle_status, item_state->>'title' AS title, updated_at
      FROM items WHERE item_type = 'job_posting_1.0' ORDER BY updated_at DESC"
```

Expected: the posting with `lifecycle_status` `live`.

## 18. Ask A for its records, as B's sync does

B's Adapter signs the request and sends it to A. A checks the signature and its
agreement with B, then answers from A's signals-search.

```bash
curl -s -X POST localhost:8093/exchange/v1/caller/discover -H 'Content-Type: application/json' -d '{
 "context":{"action":"discover","version":"2.0.0",
  "bapId":"exchange-b.local","bapUri":"https://exchange-b.local",
  "bppId":"exchange-a.local","bppUri":"https://exchange-a.local",
  "messageId":"manual-1","transactionId":"manual-1","timestamp":"2026-12-08T00:00:00Z","ttl":"PT30S",
  "schemaContext":["https://exchange-a.local/schemas/blue_dot/provider/job_posting_1.0/context.jsonld"]},
 "message":{"intent":{},"pagination":{"limit":100,"offset":0}}}' | python3 -m json.tool
```

Expected: `"action":"on_discover"`, the posting from step 17 in `message.items`
with public fields only, and `message.meta` as `{"total":…,"limit":100,"offset":0}`.

## 19. Sync now

Without this call, B copies A every 15 minutes (`federationRefreshSeconds`).

```bash
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
curl -s -X POST localhost:8093/crawl/sync -H 'Content-Type: application/json' \
  -d '{"exchangeId":"exchange-a.local"}'
sleep 5
docker logs --since $since exchange-b-adapter 2>&1 | grep 'exchange synced' | grep job_posting
```

| Answer | Meaning |
|---|---|
| `202` `{"exchangeId":"exchange-a.local","status":"started"}` | The sync started |
| `409` | A sync is already running; try again when it ends |

Expected log line: `exchange synced networkId=exchange-a.local … pages=1
accepted=1 unchanged=0 deleted=0 rejected=0 skipped=0`. A posting already
copied counts as `unchanged`.

For A to copy B, call port `8092` with `"exchangeId":"exchange-b.local"` and
read `exchange-a-adapter`'s log.

## 20. Check the copies in B's database

```bash
sqlB "SELECT item_network, item_type, item_id, created_by, lifecycle_status, item_state->>'title' AS title,
             updated_at, expires_at
      FROM items WHERE item_network = 'exchange-a.local' ORDER BY updated_at DESC"
```

Expected: one row per live posting in A, with the same `item_id` as in step 17.
A copy is stored under the id of the exchange it came from (`item_network =
exchange-a.local`, in partition `i_p_exchangealocal`) and is owned by the
`system` user (`created_by = system`). `expires_at` is `projectionTtl` ahead
(one hour here) and moves forward on every sync; B's own records have it empty.

The two counts match:

```bash
sqlA "SELECT count(*) FROM items WHERE item_network = 'blue_dot' AND item_type = 'job_posting_1.0' AND lifecycle_status = 'live'"
sqlB "SELECT count(*) FROM items WHERE item_network = 'exchange-a.local' AND item_type = 'job_posting_1.0'"
```

A copy shows in B's discover (step 15) only once B's worker has embedded it,
which needs B's embedding server running.

## 21. Withdraw a posting

| Step | Action | Expected |
|---|---|---|
| 1 | Pause the posting in A's portal | - |
| 2 | Step 19 | `deleted=1` |
| 3 | Step 20 | The row is gone |
| 4 | Publish the posting again in A's portal, then step 19 | `accepted=1`; the row is back |

A record in B that A no longer holds is deleted only after a complete walk of
A. A failed walk or publish deletes nothing: the copies stay until
`expires_at`.

## Masked records only (R1.6)

Steps 22–24 check what leaves an exchange: public `item_state` fields, plus the
masks of private fields that reveal nothing beyond a first letter (the name
and location masks are shared; phone and email are held back), no location label of
a private location field, and no profile of an owner aged 18 or under, or of
unknown age.

## 22. Add two test seeker profiles on A

Test data: an adult (age 30) and a minor (age 16), each with masked private
fields (`name`, `phone`, `location`) and a labelled location. The `seeker`
partition is created if A has no seeker profile yet.

```bash
sqlA "BEGIN;
CREATE TABLE IF NOT EXISTS i_p_bluedot_seeker PARTITION OF i_p_bluedot FOR VALUES IN ('seeker');
INSERT INTO \"user\" (id, name, email_verified, created_at, updated_at, age) VALUES
  ('r16-adult', 'R1.6 test adult', false, now(), now(), 30),
  ('r16-minor', 'R1.6 test minor', false, now(), now(), 16) ON CONFLICT (id) DO NOTHING;
INSERT INTO items (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url,
                   item_state, item_locations, created_by, lifecycle_status) VALUES
  ('blue_dot','seeker','profile_1.0','16000000-0000-4000-8000-00000000000a','http://localhost:2742',
   'http://localhost:2742/api/v1/network/schema/blue_dot/seeker/profile_1.0',
   '{\"name\":\"R***\",\"phone\":\"98******10\",\"location\":\"K***\",\"gender\":\"female\",\"age\":30,\"nameOfJobRolesInterestedIn\":\"Data entry operator\"}',
   '[{\"lat\":12.9367,\"lng\":77.6261,\"label\":\"4th Cross, Koramangala\"}]', 'r16-adult', 'live'),
  ('blue_dot','seeker','profile_1.0','16000000-0000-4000-8000-00000000000b','http://localhost:2742',
   'http://localhost:2742/api/v1/network/schema/blue_dot/seeker/profile_1.0',
   '{\"name\":\"M***\",\"phone\":\"97******22\",\"location\":\"J***\",\"gender\":\"male\",\"age\":16,\"nameOfJobRolesInterestedIn\":\"Helper\"}',
   '[{\"lat\":12.9101,\"lng\":77.5912,\"label\":\"Jayanagar 4th Block\"}]', 'r16-minor', 'live')
ON CONFLICT DO NOTHING;
COMMIT;"
```

## 23. A's sync answer and B's copy

```bash
curl -s -X POST localhost:3100/v2/discover -H "Authorization: Bearer $(tok A)" -H 'content-type: application/json' \
  -d '{"context":{"messageId":"r16","networkId":"blue_dot","domain":"seeker","itemType":"profile_1.0"},"message":{"intent":{}}}' \
  | python3 -m json.tool
curl -s -X POST localhost:8093/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-a.local"}'
sqlB "SELECT item_id, created_by, item_state, item_locations FROM items
      WHERE item_network = 'exchange-a.local' AND item_domain = 'seeker'"
```

| Check | Expected |
|---|---|
| A's answer | One item, `…000a` (the adult). `item_state` holds `name: "R***"` and `location: "K***"` (the masks), `gender`, `age`, `nameOfJobRolesInterestedIn`: no `phone`. `item_locations` has `lat` and `lng`, no `label`. No `created_by`. |
| Log line for the seeker pack | `accepted=1` |
| B's copy | The same fields, `created_by = system`. The minor (`…000b`) is not there. |

## 24. Remove the test profiles

```bash
sqlA "DELETE FROM items WHERE item_id IN ('16000000-0000-4000-8000-00000000000a','16000000-0000-4000-8000-00000000000b');
      DELETE FROM \"user\" WHERE id IN ('r16-adult','r16-minor')"
curl -s -X POST localhost:8093/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-a.local"}'
```

Expected: the seeker pack's log line shows `deleted=1`; B holds no seeker copy of A.

## One domain per exchange (R1.8)

Steps 25–27 run A as a seeker-only exchange and B as a provider-only exchange.
A's seekers see B's job postings as copies: a domain A does not serve but that
belongs to its exchange network is *exchange-only* (copies only, read-only).

## 25. Serve one domain per stack

Add `SERVED_DOMAINS=blue_dot/seeker` to `.env` (A) and
`SERVED_DOMAINS=blue_dot/provider` to `stack-b.env` (B), then recreate both
APIs and publish again:

```bash
docker compose -f docker-compose.exchange.yml up -d --no-deps --force-recreate signals-api
B up -d --no-deps --force-recreate signals-api
HA publish      # the seeker pack only
HB publish      # the provider pack only
curl -s localhost:2742/api/v1/auth/config | python3 -c 'import json,sys; print(json.load(sys.stdin)["exchangeOnlyDomains"])'   # ['provider']
```

## 26. One-way agreement: B's postings to A

```bash
HB suspend --network-id exchange-a.local --direction source       # B stops copying from A
curl -s -X DELETE localhost:3101/v1/exchanges/exchange-a.local/records -H "Authorization: Bearer $(tok B)"   # A's copies on B
HA suspend --network-id exchange-b.local --direction requester    # B may no longer copy from A
HA admit --network-id exchange-b.local --direction source --schema-packs all
HB admit --network-id exchange-a.local --direction requester --schema-packs all
curl -s -X POST localhost:8092/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-b.local"}'
```

Expected: `HA list` shows B as `source`, `HB list` shows A as `requester`;
A's adapter log shows `exchange synced … provider … accepted=` or `unchanged=`
for B's live postings. A's embedding server must run to index them.

## 27. A's Providers tab

```bash
curl -s -X POST localhost:2742/api/v1/network/item/discover -H 'Content-Type: application/json' \
  -d '{"item_network":"blue_dot","item_domain":"provider","item_type":"job_posting_1.0","limit":20,"offset":0}' \
  | python3 -m json.tool
```

| Check | Expected |
|---|---|
| Items | B's postings only, `item_network: exchange-b.local`, `created_by: system` |
| `meta` | `totalLocal: 0`, `totalOther`: the copies |
| The same with `"exchange_scope":"local"` | Still copies only |
| A's portal (http://localhost:5173), Providers tab | B's postings with the globe icon, no actions; Source shows only "Other exchanges (n)" |
| Creating a job posting on A | Refused: A does not serve provider |

To go back to both domains on both stacks, remove the two `SERVED_DOMAINS`
lines, recreate both APIs, publish again and admit both directions (step 6).

## Schema transformation (R1.9)

Steps 28–31 run B with a different job-posting schema and convert B's postings
into A's schema with a mapping. Both files are in `local-setup/schemas/`:
`network.a.json` (the `bluedots-schemas` reference, provider `job_posting_1.0`)
and `network.b.json` (provider `job_posting_2.0`: fields renamed, employment
types in capitals, salary as an object, `sector` in place of
`isGovernmentJob`). The mapping is
`exchange-adapter/deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0.yaml`,
served by A's front door. Steps 25–27 (one domain per stack) apply too.

## 28. Give each stack its schema

`NETWORK_CONFIG_FILE` (relative to `local-setup`) sets the network config of
signals-api and signals-search; unset, both use the repository's file.

```bash
NETWORK_CONFIG_FILE=./schemas/network.a.json docker compose -f docker-compose.exchange.yml --profile search \
  up -d --no-deps --force-recreate signals-api signals-search-api signals-search-worker
NETWORK_CONFIG_FILE=./schemas/network.b.json B --profile search \
  up -d --no-deps --force-recreate signals-api signals-search-api signals-search-worker
HB publish --projection-ttl 3600
HA publish --projection-ttl 3600
```

Expected: `curl -s localhost:2743/api/v1/network/schemas` lists
`provider/job_posting_2.0`. Publish with the same `--projection-ttl` as before:
a descriptor without it, after one with it, is refused on the next admit
("is the one we hold, with different contents").

## 29. Test postings on B (job_posting_2.0)

```bash
sqlB "INSERT INTO items (item_network, item_domain, item_type, item_id, item_instance_url, item_schema_url,
  item_state, item_locations, created_by, lifecycle_status)
SELECT 'blue_dot','provider','job_posting_2.0','19000000-0000-4000-8000-000000000001','http://localhost:2742',
  'http://localhost:2742/api/v1/network/schema/blue_dot/provider/job_posting_2.0',
  '{\"employerName\":\"Mysuru Textiles\",\"jobRole\":\"Tailor\",\"title\":\"Tailor\",\"numberOfOpenings\":4,\"employmentType\":\"FULL_TIME\",
    \"salary\":{\"min\":180000,\"max\":240000,\"currency\":\"INR\"},\"sector\":\"PRIVATE\",
    \"workLocation\":\"M***\",\"contactPersonName\":\"R***\",\"contactPhone\":\"987***\"}',
  '[{\"lat\":12.31,\"lng\":76.65,\"label\":\"Vijayanagar, Mysuru\"}]', id, 'live'
FROM \"user\" WHERE email IS NOT NULL LIMIT 1"
```

The posting stores masks (`R***`, `987***`) in place of its hiring contact, and raw SQL cannot store the real values (the API keeps them encrypted). Before the actions steps, set a test contact through B's API, as in `exchange-demo/EXCHANGE_DEMO_RUNBOOK.md` step 7: make `test-provider-1-b@example.in` the owner, sign in at http://localhost:3000 and set Hiring Manager Name `Ravi Kumar`, Mobile `+919876500001`, Email `ravi.textiles@example.in` on the posting's edit page. Otherwise the seeker sees only masks after an acceptance.

## 30. Admit the 2.0 pack: first without a mapping, then with one

This step uses the Release 1 commands. In the aggregator console the same is
**Connect** → **Check** → tick the pack → **Our schema** → paste the mapping
(the repository file below is the example) → **Test on a sample record**
(`job_posting_2.0_v2.sample.json` beside it, when A does not copy the pack yet)
→ **Send request**; B approves in **Requests**.

```bash
P2=https://exchange-b.local/schemas/blue_dot/provider/job_posting_2.0/attributes.yaml
A1=https://exchange-a.local/schemas/blue_dot/provider/job_posting_1.0/attributes.yaml
M=https://exchange-a.local/mappings/exchange-b.local/job_posting_2.0.yaml
HB admit --network-id exchange-a.local --direction requester --schema-packs $P2
HA admit --network-id exchange-b.local --direction source --schema-packs $P2
HA admit --network-id exchange-b.local --direction source --schema-packs $P2 --map $P2 $A1 $M
curl -s -X POST localhost:8092/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-b.local"}'
```

| Run | Expected |
|---|---|
| Without `--map` | Refused at admit (R1.9 W7): `this exchange's network has no item schema blue_dot/provider/job_posting_2.0; name a target with --map` |
| With `--map` | `exchange synced … job_posting_2.0 … accepted=2 … rejected=1`: posting `…003` (an `employmentType` the mapping does not convert) is rejected as `SCHEMA_INVALID` (R1.9 W5); no Adapter restart needed |

## 31. A's copies, in A's schema

```bash
sqlA "SELECT item_type, item_schema_url, item_state FROM items WHERE item_network = 'exchange-b.local'"
curl -s -X POST localhost:2742/api/v1/network/item/discover -H 'Content-Type: application/json' \
  -d '{"item_network":"blue_dot","item_domain":"provider","item_type":"job_posting_1.0","limit":20,"offset":0}' | python3 -m json.tool
```

| Check | Expected |
|---|---|
| `item_type` | `job_posting_1.0` (A's) |
| `item_state` | A's names: `role`, `positions`, `natureOfJob: Full-time`, `salaryMin`/`salaryMax`, `isGovernmentJob`, masks `hiringManagerName: R***`, `jobProviderLocation: M***`; no phone or email |
| `item_schema_url` | Still B's 2.0 schema (R1.9 finding) |
| Discover, text search, `natureOfJob` and `isGovernmentJob` filters on A | Work on the converted values |

To go back to the repository's schema: recreate the same services without
`NETWORK_CONFIG_FILE`, then `HA publish` and `HB publish`, and admit the packs
again (step 6 or 26).

## Actions across exchanges (R2.1–R2.3)

Steps 32–37 have a seeker on A apply to one of B's job postings: A's web app →
A's API front → Adapter A → B's front door → Adapter B → signals-dpg B, and B's
answer back onto A's copy row. Both stacks serve both domains and admit each
other both ways (step 6), and A holds a copy of a live posting of B (steps
17–20 with the roles swapped: `curl -s -X POST localhost:8092/crawl/sync -H
'Content-Type: application/json' -d '{"exchangeId":"exchange-b.local"}'`).

```mermaid
sequenceDiagram
  actor U as Seeker on A
  participant FA as API front A (2744)
  participant NA as Adapter A
  participant DA as signals-dpg A
  participant NB as Adapter B
  participant DB as signals-dpg B
  U->>FA: apply on B's posting
  FA->>NA: perform
  NA->>DA: perform with the Adapter token
  DA-->>NA: copy row requested, prepared request
  NA->>NB: signed confirm (front door B, /confirm)
  NB->>DB: peer route with the Adapter token
  DB-->>NB: action created
  NB-->>NA: signed on_confirm
  NA->>DA: update-status: B's status on the copy row
  NA-->>U: answer
```

## 32. Settings

| File | Line | Stack |
|---|---|---|
| `.env` | `KEYCLOAK_SERVICE_CLIENT_IDS=exchange-adapter` (append with a comma if other clients are listed) | A and B |
| `.env` | `EXCHANGE_ADAPTER_CLIENT_SECRET=exchange-adapter-dev-secret-change-me` | A and B |
| `.env` | `UI_CONFIG_JS=./ui-config.a.js` | A (B's `stack-b.env` already sets `./ui-config.b.js`) |
| `stack-b.env` | `EXCHANGE_API_FRONT_PORT=2745` | B |
| `.env` | `ALLOWED_ORIGINS=http://localhost:5173,http://localhost:2742,http://localhost:2744`, `API_BASE_URL=http://localhost:2744` | A (sign-in returns to the front). The API image runs with `NODE_ENV=production`, where a set `ALLOWED_ORIGINS` replaces the localhost defaults, so list the web app too |
| `stack-b.env` | `ALLOWED_ORIGINS=http://localhost:3000,http://localhost:2743,http://localhost:2745`, `API_BASE_URL=http://localhost:2745` | B (without it, B's sign-in returns to `localhost:2742`, A's API) |
| `.env.search` | `EXCHANGE_ACTIONS_ENABLED=true` (next to `EXCHANGE_NETWORK_ID`) | A and B (both APIs read it) |

The `exchange-adapter` client and the pinned issuer: `LOCAL_SETUP.md` §8.4,
Adapter token. A running Keycloak also needs each front's sign-in return address
(`API_BASE_URL` only reaches a Keycloak created after it is set):

```bash
kc() { docker exec "$1" /opt/keycloak/bin/kcadm.sh "${@:2}"; }
for k in signals-keycloak:2744 signals-b-keycloak:2745; do
  c=${k%%:*}; port=${k##*:}
  kc $c config credentials --server http://localhost:8080 --realm master --user admin --password admin
  id=$(kc $c get clients -r bluedots -q clientId=signals-ui --fields id | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["id"])')
  kc $c get clients/$id -r bluedots --fields redirectUris,webOrigins | python3 -c "import json,sys; d=json.load(sys.stdin); u='http://localhost:$port'; print(json.dumps({'redirectUris': d['redirectUris']+[u+'/api/v1/auth/session/callback'], 'webOrigins': d['webOrigins']+[u]}))" \
    | docker exec -i $c /opt/keycloak/bin/kcadm.sh update clients/$id -r bluedots -f -
done
``` Then recreate what reads them:

```bash
docker compose -f docker-compose.exchange.yml up -d --no-deps --force-recreate signals-api signals-ui exchange-adapter exchange-api-front
B up -d --no-deps --force-recreate signals-api signals-ui exchange-adapter exchange-api-front
```

## 33. Checks before acting

```bash
curl -s localhost:2744/api/v1/auth/config | python3 -c 'import json,sys; print(json.load(sys.stdin)["exchangeActionsEnabled"])'   # True (A, through the front)
curl -s localhost:2745/api/v1/auth/config | python3 -c 'import json,sys; print(json.load(sys.stdin)["exchangeActionsEnabled"])'   # True (B)
claims() { python3 -c 'import sys,json,base64; p=sys.stdin.read().split(".")[1]; c=json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4))); print(c["iss"], c["azp"])'; }
tok A | claims      # http://localhost:8080/realms/bluedots exchange-adapter
tok B | claims      # http://localhost:8180/realms/bluedots exchange-adapter
```

Expected: `True` twice, and each token's issuer is its stack's browser-facing
Keycloak URL. A's web app (http://localhost:5173) now calls `localhost:2744`.

## 34. Apply from A's portal

| Step | Action | Expected |
|---|---|---|
| 1 | Sign in on A as a seeker with a live profile; open Providers | B's postings carry the globe tag and now show the apply action; no match score, Share or bulk select |
| 2 | Apply to one of B's postings, tick the consent | Success toast; the row in My actions carries "from exchange-b.local" and B's status (`created`), with no status buttons or contact |
| 3 | B's Mailpit, http://localhost:8026 | Action emails need a notification service, which this local setup does not run: only sign-in codes arrive |

```bash
sqlA "SELECT action_id, action_status, update_count, source_item_owner, target_item_owner
      FROM item_actions WHERE partition_network = 'exchange-b.local'"
sqlB "SELECT action_id, action_status, source_item_network, source_item_owner
      FROM item_actions WHERE source_item_network = 'exchange-a.local'"
sqlB "SELECT count(*) FROM consent_record WHERE action_id IN
      (SELECT action_id FROM item_actions WHERE source_item_network = 'exchange-a.local')"
```

| Check | Expected |
|---|---|
| A's copy row | Partition `exchange-b.local`, B's status, `source_item_owner` = A's user id, `target_item_owner` = `system` |
| B's row | The same `action_id`; `source_item_network` = `exchange-a.local`; `source_item_owner` is a 43-character reference, not A's user id |
| B's consent rows for it | `0`: consent stays on A |

## 35. Repeat and limit

Apply to the same posting again: refused `ACTION_LIMIT_REACHED` (A's pair cap).
`docker logs exchange-b-adapter 2>&1 | grep -c confirm` does not grow for it.

## 36. Refusals

| Step | Action | Expected |
|---|---|---|
| 1 | `HB suspend --network-id exchange-a.local --direction requester`, wait a minute, apply to another of B's postings | Message "not admitted" (`EXCHANGE_NOT_ADMITTED`); A's copy row `failed`; no row on B. Admit again afterwards (step 6) |
| 2 | `docker stop exchange-b-adapter`, apply to another posting | Answer after about 10 s, shown as Pending; A's copy row stays `requested`. `docker start exchange-b-adapter` |
| 3 | Set A's web app back to `localhost:2742` (`UI_CONFIG_JS=./ui-config.js`, recreate `signals-ui`) and apply | `EXCHANGE_ROUTE_REQUIRED`: signals-dpg accepts actions on copies from the Adapter only. Set it back to `ui-config.a.js` |
| 4 | `EXCHANGE_ACTIONS_ENABLED=false`, recreate `signals-api` | Actions on copies are hidden again; a direct call is refused `EXCHANGE_ACTIONS_DISABLED` |

## 37. The other direction

With a seeker profile on B and a live posting on A copied to B, apply from B's
portal (http://localhost:3000) to A's posting. The same checks as step 34 with
A and B swapped (`sqlA` and `sqlB` exchanged, Mailpit http://localhost:8025).

## 38. Settings for consent and contacts

| Need | Where |
|---|---|
| Steps 32–34 done; A holds copies of B's postings | Above |
| A test contact on B's posting, and one on A's seeker profile | Step 29 note (B); the seeker's own email and phone on A's profile |
| A's seeker and B's posting owner can sign in | `test-seeker-1@example.in` on A (Mailpit 8025); `test-provider-1-b@example.in` on B (Mailpit 8026) |
| Consent text for `apply` and `connect` | `exchange_initiate` and `exchange_accept` in `examples/schemas/blue_dot/consent.json` (current version 3, with a notice) |

```bash
sqlA "SELECT action_id, action_status, update_count FROM item_actions WHERE partition_network = 'exchange-b.local'"
sqlB "SELECT action_id, action_status, update_count FROM item_actions WHERE source_item_network = 'exchange-a.local'"
```

## 39. Apply with the exchange notice

| Step | Action | Expected |
|---|---|---|
| 1 | On A, as the seeker, apply to one of B's postings | The dialog shows the notice "Sharing your details with another Blue Dots exchange", with `exchange-b.local` filled in |
| 2 | Look at the tick box before reading | Locked until the notice is scrolled to the end |
| 3 | Scroll to the end, tick, apply | Success; the row in My actions shows B's status (`created`) |

```bash
sqlA "SELECT action_stage, document_version, metadata->>'exchange' AS exchange FROM consent_record WHERE action_id IN (SELECT action_id FROM item_actions WHERE partition_network = 'exchange-b.local') ORDER BY created_at DESC LIMIT 1"
sqlB "SELECT count(*) FROM consent_record WHERE action_id IN (SELECT action_id FROM item_actions WHERE source_item_network = 'exchange-a.local')"
```

| Check | Expected |
|---|---|
| A's consent row | `action_stage` `exchange_initiate`, `document_version` `3`, `exchange` `exchange-b.local` |
| B's consent rows for it | `0`: consent is recorded on A only, and no `initiate` row is written in addition |

## 40. Accept on B, with consent and contacts on both sides

| Step | Action | Expected |
|---|---|---|
| 1 | On B, as the posting's owner, open My actions → Received. The row carries the tag `from exchange-a.local` | Row `created`; no contact of A's seeker |
| 2 | Row menu → **Accept** | The dialog shows the exchange notice for B, locked until read; accept is refused without the tick (`CONSENT_REQUIRED`) |
| 3 | Read, tick, confirm | Row `accepted` on B |
| 4 | On A, after a few seconds, reload My actions | The copy row shows `accepted`; **View profile** shows B's contact (name, email, phone) |
| 5 | On B, row menu | A's seeker contact is shown |

```bash
sqlB "SELECT action_stage, document_version, metadata->>'exchange' AS exchange FROM consent_record WHERE action_id IN (SELECT action_id FROM item_actions WHERE source_item_network = 'exchange-a.local') ORDER BY created_at DESC LIMIT 1"
sqlA "SELECT count(*) FROM consent_record WHERE action_stage = 'exchange_accept'"
sqlA "SELECT left(event_payload->>'exchange_contact', 3) FROM action_events WHERE event_payload ? 'exchange_contact' ORDER BY created_at DESC LIMIT 1"
sqlB "SELECT left(event_payload->>'exchange_contact', 3) FROM action_events WHERE event_payload ? 'exchange_contact' ORDER BY created_at DESC LIMIT 1"
```

| Check | Expected |
|---|---|
| B's consent row | `exchange_accept`, `exchange` `exchange-a.local` |
| A's `exchange_accept` rows | `0` (A has no such row; it only holds `exchange_initiate`) |
| `exchange_contact` on each side | `v1` followed by `:`: encrypted at rest (AES-256-GCM, never plain text). The query shows the first 3 characters |
| Contact before acceptance | Not on either side: with the row `created`, contact details answer `PII_NOT_REVEALED` |

## 41. Reject (no contact)

Apply to a second posting of B, then on B choose **Reject**, read the notice, tick, confirm.

| Check | Expected |
|---|---|
| B | Row `rejected`; one more `exchange_accept` row (a reject needs consent too) |
| A | Copy row `rejected`; no **View profile** |
| Contacts | Neither side stored one for this action |

## 42. Withdraw before an answer

Apply to a third posting. Before B answers, on A: row menu → **Withdraw**, confirm.

| Check | Expected |
|---|---|
| A | Copy row `cancelled` after B's `on_cancel` |
| B | Row `cancelled`; `update_count` `0` |
| Logs | `docker logs exchange-b-adapter 2>&1 \| grep cancel` shows the receiver call |

## 43. Withdraw after an answer is refused

A withdraw is refused once B has answered (`RECEIVER_ALREADY_ACTED`). Once A holds B's answer, the app hides **Withdraw** and A's API refuses it itself. To see B's refusal, make A miss B's answer for a moment:

| Step | Action |
|---|---|
| 1 | Apply to a posting; `docker stop exchange-a-adapter` |
| 2 | On B, accept the row (consent). B's answer to A is not delivered and is queued |
| 3 | `docker start exchange-a-adapter`, and within about 30 seconds, before the first retry, on A: row menu → **Withdraw** (A still shows the old status) |

Expected: refused `RECEIVER_ALREADY_ACTED` ("Cannot cancel; the receiver has already responded to this request."); A's row is not changed; B's row stays `accepted`. Shortly after, the retry delivers B's answer and A's row shows `accepted`. The window is short; repeat from step 1 if the retry came first (A then refuses at once).

## 44. A is down when B accepts (retry)

| Step | Action | Expected |
|---|---|---|
| 1 | Apply to a posting; `docker stop exchange-a-adapter` | |
| 2 | On B, accept (consent) | B's row `accepted` at once; the owner's answer stands |
| 3 | `docker logs exchange-b-adapter 2>&1 \| grep on_status` | A warning that the `on_status` was not delivered |
| 3a | `docker exec signals-b-redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ZCARD exchange:actions:retry'` (A: `signals-redis`) | `1` or more: the queued `on_status`. `HLEN exchange:actions:retry:jobs` gives the same count. The payload is encrypted, so a job shows only its kind, peer and action id |
| 4 | `docker start exchange-a-adapter`; wait about a minute | A's copy row becomes `accepted` with B's contact; then A sends its seeker's contact to B (`update`) |

The first retry is after 30 s, then waits double up to 1 hour, for 24 hours; the same `action_id` and `update_count` go out each time, so B applies it once. Messages given up after 24 hours are logged as `… not delivered after 24h0m0s; given up`.

## 45. Confirm that only ciphertext crosses

The receiving Adapter logs each message it receives at `info` (module `exchangeReceiver`): a line with `"url":"/exchange/v1/receiver/confirm"` (also `on_status`, `update`, `cancel`) and a `body` field holding the whole message. In that body `context` is in clear and `message.action` is the encrypted envelope. The front door (nginx) logs requests, not bodies. After steps 39–44:

```bash
# The envelope B received from A: alg and kid, no readable fields
docker logs exchange-b-adapter 2>&1 | grep '/exchange/v1/receiver/confirm' | tail -1 | grep -o 'action[^,]*HPKE[^,]*'
# A received on_status from B the same way
docker logs exchange-a-adapter 2>&1 | grep '/exchange/v1/receiver/on_status' | tail -1 | grep -o 'action[^,]*HPKE[^,]*'
```

The body is a JSON string inside the log line, so its quotes are escaped (`\"alg\":\"HPKE-X25519-SHA256-AES256GCM\"`); adapt the `grep -o` pattern if your log format differs. Then, with the test contacts of step 29 and the seeker's own, check that none of them appears in any log:

```bash
for c in exchange-a-adapter exchange-b-adapter exchange-a-edge exchange-b-edge; do
  echo "$c: $(docker logs $c 2>&1 | grep -c -e 'ravi.textiles@example.in' -e '+919876500001')"
done
docker logs exchange-b-edge 2>&1 | grep -E 'POST /(confirm|on_status|update|cancel)'
```

| Check | Expected |
|---|---|
| Envelope in the receiver logs | `action…HPKE-X25519-SHA256-AES256GCM` for both calls; no contact, name or posting field readable inside `message.action` |
| Contact values in the four logs | `0` each |
| Front door B log | Lines for `POST /confirm`, `/update` and `/cancel` with status 200 (A's calls); A's front door shows `/on_status`. Messages did cross, and the logs hold no contact |

What crosses is each action message's `context` in clear and its `message.action` as `{"alg": "HPKE-X25519-SHA256-AES256GCM", "kid", "enc", "ct"}`. Both exchanges publish the key it is encrypted to: `curl -sk https://localhost:8443/.well-known/jwks.json` (B: 8444) lists a key with `"use": "enc"`, `"crv": "X25519"`. A message to an exchange that publishes no such key is not sent (`EXCHANGE_NOT_ADMITTED`); one that does not decrypt is refused `ENCRYPTION_FAILED`. To see the bytes themselves, capture the plain hop between a front door and its Adapter (port 8081 on the Adapter's container) with a packet tool of your choice; this was not run when these steps were written.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `error: the following arguments are required: command` | Shortcut called without a command, or its body run on its own | Define the shortcuts (step 1), then call one with a command: `HA list` |
| `command not found: HA` or `B` | New terminal: shortcuts exist only in the shell that defined them | Define them again (step 1) |
| `reaching the registry … Connection refused` | Registry still starting | Wait about a minute |
| `run.sh: exchange-b-adapter is not running` | Stack B not running | `LOCAL_SETUP.md` §8.1 |
| An answer right after suspend or remove | 60-second registry cache | Wait a minute and send again |
| `register` fails: the registry did not store the key | Vault recreated with a new key | Reset in `LOCAL_SETUP.md` §8.5 |
| `FORBIDDEN_CALLER` on sync, publish or purge | The call carried an API key, not the Adapter's token | Use `tok A` on 3100, `tok B` on 3101 |
| `curl localhost:3100/health` (or `3101`) fails | signals-search not running on that stack | `LOCAL_SETUP.md` §8.4 |
| `UNAUTHORIZED` `valid bearer token required` from search | The token is another stack's, its issuer is not pinned, or the client secret is wrong | Use that stack's `tok`; `LOCAL_SETUP.md` §8.4, Adapter token |
| No `exchange synced` line after step 19 | The sync stopped; nothing was deleted | `docker logs exchange-b-adapter 2>&1 \| grep catalogcrawler \| tail` shows why |
| `exchange synced` with `accepted=0` and no row in step 20 | A holds no live job posting, or the posting is not shareable | Step 17; check A's answer in step 18 |
| `202` for an exchange id that is not admitted | `/crawl/sync` accepts any id; nothing is copied | Use an id from `HB list` |
| `EXCHANGE_ROUTE_REQUIRED` from A's portal | The web app calls signals-api directly, or Adapter A has no token | Step 32: `UI_CONFIG_JS`, `EXCHANGE_ADAPTER_CLIENT_SECRET`; `docker logs exchange-a-adapter` |
| `EXCHANGE_NOT_ADMITTED` with an agreement in place | The agreement does not cover the posting's pack, or two packs map to the same type | `HA list`, `HB list` |
| Actions still hidden on copies | `exchangeActionsEnabled` is false | Step 32, `.env.search`; recreate `signals-api` |

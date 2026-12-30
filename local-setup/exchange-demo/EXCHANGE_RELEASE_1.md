# Blue Dots Exchange: release 1 changes

## Summary

Release 1 connects independent Blue Dots exchanges. Two exchanges agree to trust each other (handshake), one copies the other's shareable records on a schedule (sync), and its portal shows those copies next to its own records (discover). The code is in three repositories: `exchange-adapter`, `signals-search` and `signals-dpg`.

## Highlights

| Item | Description |
|---|---|
| Trust | Every message between exchanges is signed (Ed25519). Private keys stay in Vault; public keys are in each exchange's registry (Sunbird RC). |
| Agreement | Each operator runs `handshake.py`. Records flow only in a direction both sides admitted, and only for the schema packs named. |
| Copies | A copy is an `items` row with `item_network` = the source exchange id, `created_by = 'system'` and an `expires_at`. |
| Pull | The receiving exchange's Crawler asks the source page by page; the source answers from its own signals-search. |
| Privacy | Only public fields and first-letter masks leave an exchange; phone, email and government id never do. Age-gated domains share adult profiles only. |

## Architecture

One exchange and its peer. Exchange B has the same parts as A.

```mermaid
flowchart LR
  peer["Exchange B<br/>front door"]
  edge["Front door<br/>nginx, TLS"]
  adapter["Exchange Adapter<br/>receiver, caller, crawler"]
  vault["Vault<br/>signing keys"]
  registry["Registry<br/>Sunbird RC"]
  search["signals-search API<br/>sync, publish, /v2/discover"]
  db[("Postgres<br/>items")]
  api["signals-dpg API<br/>and portal"]
  peer --> edge
  edge --> adapter
  adapter --> peer
  adapter --> vault
  adapter --> registry
  adapter --> search
  search --> db
  api --> search
  api --> db
```

| Part | Repo | Role |
|---|---|---|
| Front door | `exchange-adapter` (`deploy/exchange/edge`) | The only entry for other exchanges: published documents, schemas, mappings and `/discover` |
| Exchange Adapter | `exchange-adapter` | Verifies and signs messages; the Crawler runs the sync |
| Vault, registry | `exchange-adapter` (`deploy/exchange`) | Signing keys; peers, agreements and schema packs |
| Handshake toolbox | `exchange-adapter` (`deploy/exchange/federation`) | `handshake.py`, run by the operator |
| signals-search API | `signals-search` | Answers a sync, stores copies, deletes and expires them, searches records and copies together |
| signals-dpg API and portal | `signals-dpg` | Owns `items`; shows copies in the list, on the map and in a record view |

The adapter is a fork of the OAN network adapter. Exchange code sits in its own places (`deploy/exchange/`, `docs/exchange/`, exchange config files); upstream files keep their names.

## Handshake

Each operator runs `handshake.py` in their own stack (`exchange-handshake` service).

```mermaid
sequenceDiagram
  participant A as Operator A
  participant B as Operator B
  Note over A,B: 1. register, 2. publish (each side)
  A->>B: 3. verify B's documents
  B->>A: 3. verify A's documents
  Note over B: 4. admit A
  Note over A: 5. admit B
  Note over A,B: 6. list shows the agreement
```

| Step | Command | What it does |
|---|---|---|
| 1 | `register` | Creates the exchange's own registry entry from the Vault keyset, and one `SchemaRegistry` row per served item schema (`bluedots:<network>.<domain>.<item_type>`) |
| 2 | `publish --projection-ttl 3600` | Signs and writes `/.well-known/exchange`, `jwks.json`, `schema-packs.json` and each item schema under `/schemas/`. Advertises served item schemas only. `--projection-ttl`: how long a peer may keep a copy |
| 3 | `verify --network-id <id>` | Fetches the peer's documents and checks the signature. Changes nothing |
| 4 | `admit … --direction requester --schema-packs <pack>` | The peer may read these packs from us |
| 5 | `admit … --direction source --schema-packs <pack> --map <peer pack> <our pack> <mapping url>` | We copy these packs from the peer, converted by the mapping |
| - | `suspend`, `remove`, `purge` | `suspend` withdraws one direction, `remove` deletes the peer, `purge` deletes its copies again. Withdrawing `source` and `remove` also delete the peer's copies |

| Rule at `admit --direction source` | Rejected with |
|---|---|
| A pack whose item type this network does not have needs `--map` | `this exchange's network has no item schema …; name a target with --map` |
| A `--map` target must be an item schema of this network | `not an item schema of this exchange's network` |
| A pack landing in an age-gated domain needs the source to age-gate it too (`ageGatedDomains` in its descriptor) | `… is age-gated here, and … does not state that it age-gates …` |

An agreement is stored in the peer's registry entry (`federationRole.source` / `requester`, with `schemaPacks` and `schemaMappings`). A schema pack is the URL `https://<exchange>/schemas/<network>/<domain>/<item_type>/attributes.yaml`.

A mapping is a JSONata file (`jsonmapper` format) written by the receiving operator, hosted under `https://<exchange>/mappings/<source exchange>/`. `admit` does not fetch it; the first sync does.

### Rejected messages

The Adapter's receiver (`/exchange/v1/receiver/`) checks every message from another exchange.

| Rejected because | Code | HTTP |
|---|---|---|
| No `Authorization` header | `AUT_SIGNATURE_MISSING` | 401 |
| Body changed, wrong key, expired signature | `AUT_SIGNATURE_INVALID` | 401 |
| Sender not in the registry | `AUT_SUBSCRIBER_NOT_FOUND` | 401 |
| Sender suspended in both directions | `AUT_KEY_EXPIRED_OR_REVOKED` | 401 |
| `schemaContext` outside the sender's agreement, or a discover with no agreement | `AUT_UNAUTHORIZED_ACTION` | 400 |

The receiver caches registry lookups in Redis for the registry's `cacheTTL` (60 s), so a suspension applies within that time.

## Sync

The Crawler inside exchange A's Adapter copies each admitted source's records into A's signals-search.

```mermaid
sequenceDiagram
  participant CA as Crawler A
  participant RB as Receiver B
  participant SB as signals-search B
  participant SA as signals-search A
  CA->>RB: 1. signed discover (one pack, one page)
  Note over RB: 2. checks
  RB->>SB: 3. POST /v2/discover, sync
  SB->>RB: 4. page of shareable records
  RB->>CA: 5. signed answer
  Note over CA: 6. mapping
  CA->>SA: 7. POST /v1/publish
  CA->>SA: 8. last page: complete true
```

| Step | What happens |
|---|---|
| 1 | Body: `message: {intent, pagination: {limit, offset}}`, `schemaContext` = the one pack. 100 records per page |
| 2–3 | `checkCrossNetworkRequester` checks the pack against A's agreement. Step `exchangeSync` calls B's signals-search with B's Adapter key, `message.sync: true` and an empty intent |
| 4–5 | `message: {items, meta}` passed on unchanged. A rejects an answer that is not a sync page |
| 6 | The mapping's `required` check, then its `response` transform, on `{"record": …}`. A record that fails is skipped and logged |
| 7 | `syncRunId` per run, `ttlSeconds` = the source's `projectionTtl` |
| 8 | Deletes A's copies of that scope the run did not refresh. A failed page, a failed mapping file, or a run that skipped every record sends no `complete`, so nothing is deleted |

| Rule | Value |
|---|---|
| How often | `federationRefreshSeconds` (900 s), never longer than half the source's `projectionTtl`. The Crawler checks what is due every `catalogIntervalSeconds` (30 s) |
| Sync now | `POST /crawl/sync {"exchangeId": "…"}` on the Adapter's internal port: `202` started, `409` while a sync runs |
| One run per target | Packs stored as the same item type share one run, so neither deletes the other's copies |
| Log line | `exchange synced … accepted=… unchanged=… deleted=… rejected=… skipped=…` |

## Copies and sharing

### What leaves an exchange

signals-search builds each sync record (`src/exchange/shareable.ts`) and checks it again on publish (`src/exchange/validate.ts`).

| Field kind | Shared as |
|---|---|
| Public field | The value, except identity keys |
| Private name, location, dates, address, age/gender, URL | The mask only: at most a first letter plus `***` |
| Private phone, email, government id, other private text | Not shared |
| Location points | Coordinates kept; `label` removed when the location field is private |
| Profile in an age-gated domain (`guardian_consent_required`) | Shared only when the owner's age is known and above 18 |
| A copy held from another exchange | Never shared on |

On publish, a record that does not fit the item schema it is stored under is rejected per record (`SCHEMA_INVALID`, with the failing fields); an `item_id` already held elsewhere is rejected as `ID_IN_USE`. The rest of the page is stored.

### How a copy is stored

| Column or object | Value |
|---|---|
| `items.item_network` | The source exchange's id, for example `exchange-b.local` |
| Partition | `i_p_<exchange>`, then one per domain; created by signals-search on the first publish |
| `created_by` | `system`, a user row added by signals-dpg migration `0023_items_copies` |
| `expires_at` | Publish time plus `ttlSeconds`; NULL for local records |
| `item_type`, `item_schema_url` | The target pack on this exchange (after mapping) |
| Index | Queued on the same ingest stream as local records (`signals:item-events`) |

```mermaid
stateDiagram-v2
  [*] --> Stored: publish
  Stored --> Stored: next sync refreshes expires_at
  Stored --> Deleted: complete run without it
  Stored --> Deleted: expires_at passed
  Stored --> Deleted: suspend or remove purge
  Deleted --> [*]
```

| Deleted by | Where |
|---|---|
| Complete run | `POST /v1/publish` with `complete: true` |
| Expiry | Worker job every `EXCHANGE_EXPIRY_INTERVAL_MS` (5 min); reads only copy partitions |
| Purge | `DELETE /v1/exchanges/:exchangeId/records`, called by `suspend` (source), `remove` and `purge` |

Each of these also clears the cached `/v2/discover` pages.

## Discover and portal

| Part | Behaviour |
|---|---|
| Discover | signals-dpg calls signals-search `/v2/discover` with its own key: own records and copies, same filters, sorts and paging |
| Without search | `SIGNALS_SEARCH_URL` empty or search failing: signals-dpg reads Postgres (`meta.source: native_fallback`), copies included when `EXCHANGE_NETWORK_ID` is the browsed network |
| Source filter | `exchange_scope`: `all` (default), `local`, `other`. Portal: Filters → Source, kept in the URL as `?source=`. Without search, `other` reads this instance's copies only |
| Map | Own markers, then copies, as one list paged by `limit` and `offset`; `total` counts both. Copies are read from Postgres with the same filters and `q` as own markers, only when `EXCHANGE_NETWORK_ID` is the browsed network |
| Opening a copy | `GET /api/v1/network/item/fetch` with the copy's own `item_network` returns a live, unexpired copy |
| Exchange-only domain | A domain of the exchange network this instance does not serve (`SERVED_DOMAINS`): browsable as copies only; writes rejected. Listed in `GET /api/v1/auth/config` as `exchangeOnlyDomains` |
| Malformed copy | A copy whose id, URL or location the response cannot carry is left out of the list and the map, with a warning in the log. The map count leaves it out too; the list keeps loading past the short page |
| Read-only | Lifecycle changes and edits to a copy return 404, also for an admin. The portal shows a globe icon with "from <exchange id>" and no actions |
| Exchange Adapter as caller | Gets this exchange's own records only, never copies. If its key cannot be checked, the request answers without copies |

## Configuration

| Setting | Component | Default | Use |
|---|---|---|---|
| `federationEnabled`, `federationSink` | Crawler | `false`, `beckn` | `"true"` and `signalsSearch` run the sync described here |
| `signalsSearchUrl`, `signalsSearchApiKeyEnv` | Crawler, `exchangeSync` | - | This exchange's signals-search and the variable holding the Adapter key |
| `federationRefreshSeconds`, `catalogIntervalSeconds` | Crawler | `900`, `30` | Sync interval; how often due syncs are checked |
| `EXCHANGE_ENABLED` | signals-search | `false` | Turns on sync, publish, purge, copies in `/v2/discover` |
| `EXCHANGE_ID`, `EXCHANGE_ADAPTER_USER_ID` | signals-search | - | This exchange's id; owner of the Adapter's key |
| `EXCHANGE_NETWORK_ID` | signals-search | `blue_dot` | The one network that takes part; copies belong to it |
| `EXCHANGE_NETWORK_ID` | signals-dpg | unset | Copies in the Postgres fallback and item fetch; unset keeps the previous behaviour |

Releases go in this order: signals-search, then signals-dpg, then exchange-adapter. A signals-dpg released before signals-search still searches, without ranking, until signals-search is updated. signals-search's database user must own `items` to create copy partitions.

## Known limits

| Limit | Effect |
|---|---|
| Sync pages by offset | A record leaving `live` during a sync can shift a page; one copy is deleted until the next sync restores it |
| Mapping cache | A changed mapping file at the same URL is used after an Adapter restart, or up to an hour later. A new file name, admitted again, is used immediately |
| Discover cache | A changed (not deleted) copy can show its old values for up to `CACHE_TTL_SECONDS` (45 s) |
| One exchange network | Only `EXCHANGE_NETWORK_ID` takes part; other networks are neither synced nor stored as copies |
| One instance per network | With `EXCHANGE_NETWORK_ID` set, a domain this instance does not serve shows copies only, even when another instance of the network serves it |

## Next

| Document | For |
|---|---|
| `EXCHANGE_DEMO_RUNBOOK.md` (this folder) | Bring up two stacks and run the handshake and sync |
| `EXCHANGE_MAPPING_DEMO_RUNBOOK.md` (this folder) | Fix a mapping and re-admit |
| `exchange-adapter/docs/exchange/README.md`, `HANDSHAKE-DOCUMENTS.md` | Adapter commands, documents and settings |
| `signals-search/README.md` | Exchange endpoints and settings |

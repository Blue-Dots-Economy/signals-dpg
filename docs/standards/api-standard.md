# API standard

One standard for the HTTP APIs of Signals-DPG, aggregator-dpg, signals-search and notification-service. ai-diffusion-dpg and dpg-scoring are out of scope. Each repo's rules point here.

It applies to every new route and every route that changes. Existing routes adopt it as they change; CI blocks new breaks, not old ones (see [Checked in CI](#checked-in-ci)).

Where this standard lives long term is still open with the architect (**Pending #1017**), as for the [table standard](table-standard.md). Until then this file is the source. Rule numbers (G1–G20) match the rebuild design sign-off (#1020).

## URLs and methods (G1)

- Resource-oriented: `GET /items/{item_id}`, `POST /items`, `PATCH /items/{item_id}`, `DELETE /items/{item_id}`. Searches that need a body: `POST /items/search`. A status change is a `PATCH` of the record's `status`: `PATCH /actions/{action_id}`, and `PATCH /actions` with a list for several. One CRUD pattern per table.
- Every path starts with the version segment `/v1`. A host-level prefix in front of it is a deployment choice: Signals keeps `/api/v1` because its ingress sends `/api` to the API and the rest to the UI.
- Path segments are kebab-case and plural nouns (`/consent-records`); path parameters are snake_case (`{item_id}`). No trailing slash.
- Methods: `GET` is safe; `PUT`, `PATCH` and `DELETE` are idempotent; `POST` creates, starts something, or searches. A read never uses `POST` except a search.

## Bodies and field names (G2)

- Field names are snake_case in requests and responses. signals-search keeps its Beckn request shape (`context`, `message`) until the Exchange; only the inner field names move to snake_case.
- A single record is returned bare, not wrapped.
- A list is `{ "data": [...], "next_cursor": "..." }`; `total` only when asked for with `include=total`.
- **Tolerant reader.** Clients ignore fields and enum values they don't know. A new field or enum value is not a breaking change.
- **Null vs absent.** In a request, an absent field means "not changed" and `null` means "clear it". In a response, a field with no value is absent or `null`, consistently per field.
- **Field selection and expansion.** `fields=item_id,item_state` returns only those fields; `include=consent,allowed_actions` adds named related records, so a caller gets what it needs in one call.

## Errors (G3)

Every 4xx and 5xx response is [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details, `Content-Type: application/problem+json`:

```json
{
  "type": "https://docs.bluedotseconomy.org/errors/item_not_found",
  "title": "Item not found",
  "status": 404,
  "detail": "No item with this id is visible to you.",
  "code": "item_not_found",
  "request_id": "0193f8c2-…",
  "errors": [
    {
      "pointer": "/item_state/phone",
      "code": "pattern",
      "detail": "Enter a phone number with its country code."
    }
  ]
}
```

- `code` is the machine-readable error code, snake_case. Clients branch on `code`, never on `title` or `detail`.
- `type` is the docs URL made from the code.
- `title` and `detail` are English. Apps translate by `code`.
- Field errors go in `errors[]`, each with a JSON Pointer (RFC 6901) to the field.
- `request_id` equals the `X-Request-Id` response header.
- One central handler per service produces the body, including validation, auth and not-found errors, and one error-code catalogue per service lists the codes. How a route raises an error is the service's choice: Signals returns a result and never throws; aggregator-dpg throws `httpError()`.
- Existing `error` / `message` fields stay as aliases beside the new fields until a deprecation notice (G18).

### Status codes

| Code                          | Use for                                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| `200`                         | Read, update, search, synchronous bulk                                                         |
| `201`                         | Created; `Location` header points to the record                                                |
| `202`                         | Accepted as a job; `Location: /v1/jobs/{job_id}`                                               |
| `204`                         | Delete, or a change with nothing to return                                                     |
| `304`                         | Not modified (`If-None-Match` matched)                                                         |
| `400`                         | The request can't be read: bad JSON, wrong type, unknown parameter                             |
| `401`                         | No valid credentials                                                                           |
| `403`                         | The caller can see the record but may not do this                                              |
| `404`                         | Not found, or not visible to the caller (G4)                                                   |
| `409`                         | Conflicts with the current state (duplicate, wrong lifecycle state)                            |
| `412`                         | `If-Match` did not match                                                                       |
| `413`                         | Body or result too large                                                                       |
| `415`                         | Wrong `Content-Type`                                                                           |
| `422`                         | Well-formed but fails a rule (schema, business rule, reused idempotency key with another body) |
| `428`                         | `If-Match` required and missing                                                                |
| `429`                         | Rate limited; carries `Retry-After`                                                            |
| `500` / `502` / `503` / `504` | Server, upstream, unavailable, upstream timeout                                                |

## Access and visibility (G4, G7, G8, G12)

- A record outside the caller's reach answers `404`, not `403`, so its existence isn't leaked (G4).
- Every route declares its access rule; the service refuses to start if a route has none. In OpenAPI every operation has `security`, or `security: []` for a public route (G7).
- Caller, org and channel come from the token. Actor fields (`created_by`, `updated_by`) are filled by the server, never taken from the body (G8). The identity model is in the rebuild sign-off, item 3.
- Private fields are masked by default in every response and never appear in lists, events or logs; reveal is explicit and audited (G12).

## Lists, filters and sorting (G5, G6)

- Paging is cursor-based: `limit` (default 20, max 100) and an opaque `cursor`. The response carries `next_cursor`, absent on the last page. No page numbers or offsets.
- Simple filters are query parameters with comma lists: `?lifecycle_status=live,paused`. Sorting: `sort=-created_at,name`.
- Complex search is `POST …/search` with named filter objects in the body.

## Safe retries (G9)

- Every `POST` that creates or starts something accepts an `Idempotency-Key` header.
- The owning service keeps the key, a hash of the body and the response for 24 hours in its own Postgres, in the write's transaction.
- A retry with the same key and body returns the first response. The same key with another body answers `422`. A retry while the first request is still running answers `409`.
- Keys are scoped to the caller. Voice uses call id + tool name where the platform allows; otherwise a unique constraint blocks the duplicate.

## Concurrency and caching (G10, G20)

- Reads of a record others can edit return `ETag` (the record's `version`).
- `PATCH`, `PUT` and `DELETE` take `If-Match`. A mismatch answers `412`; a missing `If-Match` on a record others can edit answers `428`.
- `If-None-Match` on a read answers `304` when unchanged. Responses with personal data carry `Cache-Control: private, no-store`.

## Partial updates (G11)

- `PATCH` takes JSON Merge Patch (RFC 7396), `Content-Type: application/merge-patch+json`.
- Absent = unchanged, `null` = clear. Arrays are replaced whole, or get their own endpoint.

## Bulk and jobs (G13)

- Synchronous bulk takes up to 100 items and answers `200` with one result per item: the record or a problem details body.
- More than 100 items, or work longer than 30 seconds, is a job: `202` + `Location: /v1/jobs/{job_id}`. `GET` on the job returns status, progress and a result link. Files are served through short-lived download links. Completion is also published as an event.

## Rate limits (G14)

- Limits are per caller (user, client, voice key), not per IP; per IP only on public routes. Counters live in Redis.
- Responses carry the IETF `RateLimit` and `RateLimit-Policy` headers. `429` carries `Retry-After`.

## Request ids and tracing (G15)

- Accept `X-Request-Id` or generate one; return it on every response; forward it on every outbound call; write it in every log line and in `request_id` of every error.
- Propagate W3C `traceparent` (OpenTelemetry) across services.

## Data types (G17)

| Type     | Format                                     | Name ends in            |
| -------- | ------------------------------------------ | ----------------------- |
| Id       | UUID v7 (`format: uuid`)                   | `_id`                   |
| Time     | RFC 3339 UTC (`format: date-time`)         | `_at`                   |
| Date     | `YYYY-MM-DD` (`format: date`)              | `_on`                   |
| Phone    | E.164, `+<country code><number>`           | `phone`, `_phone`       |
| Country  | ISO 3166-1 alpha-2                         | `country`               |
| Language | BCP 47                                     | `language`, `locale`    |
| Location | GeoJSON                                    | `location`, `_location` |
| Money    | Integer in minor units + ISO 4217 currency | `_amount` + `currency`  |

No epoch numbers. Formats are declared in the OpenAPI schema, not as a regex where a format exists. Each service declares these once in a shared schema module.

## Language, limits and health

- `Accept-Language` selects translated labels. Error `title` and `detail` stay English.
- Request body at most 1 MB, except named upload routes. At most 100 records per page or bulk call. Server timeout 30 seconds; longer work is a job.
- Every service serves `GET /health/live` (the process is up) and `GET /health/ready` (dependencies reachable), with one body: `{ "status": "ok" | "degraded" | "down", "checks": { "<name>": "ok" | "down" } }`. `ready` answers `503` when a required dependency is down.

## Versions and deprecation (G18)

- Stay on `v1` and only add. A breaking change ships as `/v2` beside `/v1`.
- Breaking: removing or renaming a field, parameter or route; making an optional input required; narrowing a type or enum on input; changing a status code or error `code` a client relies on.
- A deprecated route or field gets `Deprecation` and `Sunset` headers and at least 90 days' notice.

## Events (G16)

Event shape and delivery are part of the event platform (rebuild sign-off, item 8), not this HTTP standard.

## Checked in CI (G19)

Every PR in each repo runs two checks on the committed `openapi.json`:

1. **Lint** against `.spectral.yaml`, the machine-checkable part of this standard. A PR fails only on findings that are new compared with its base branch, so existing routes adopt the standard as they change.
2. **Breaking-change diff** with oasdiff against the base branch. A breaking change fails the PR. An intended one (a removal after its sunset) is listed in `.oasdiff-ignore.txt` in the same PR, one line per break as oasdiff prints it (`POST /api/v1/x api path removed without deprecation`), with the reason in the PR description.

The check is `.github/scripts/api-standard-check.sh`; it runs in the `API standard` workflow on every PR. The files `.spectral.yaml`, `.github/spectral-functions/` and `.github/scripts/api-standard-check.*` are copied identically into each repo.

Operations marked `deprecated: true` skip `bd-error-problem-json` and `bd-no-offset-paging`, because they keep an old shape for old clients until they are removed. A new call must not be marked deprecated to skip them.

What the lint checks:

| Rule                    | Checks                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `bd-error-problem-json` | 4xx and 5xx responses use `application/problem+json`; skips deprecated operations      |
| `bd-error-schema`       | The problem schema has `type`, `title`, `status`, `code`                               |
| `bd-path-version`       | Paths contain the `/v1` segment (health paths excepted)                                |
| `bd-path-kebab`         | Path segments are kebab-case                                                           |
| `bd-path-param-snake`   | Path parameters are snake_case                                                         |
| `bd-field-snake`        | Property names are snake_case                                                          |
| `bd-no-offset-paging`   | No `page`, `offset`, `page_size` or `per_page` parameters; skips deprecated operations |
| `bd-limit-max`          | A `limit` parameter has `maximum` ≤ 100                                                |
| `bd-create-idempotency` | A `POST` answering `201` or `202` accepts `Idempotency-Key`                            |
| `bd-patch-merge`        | `PATCH` bodies are `application/merge-patch+json`                                      |
| `bd-security-declared`  | Every operation has `security` (or `[]` for public)                                    |
| `bd-operation-id`       | Every operation has an `operationId`                                                   |
| `bd-time-format`        | `*_at` fields are `format: date-time`; `*_on` fields are `format: date`                |
| `bd-id-format`          | `*_id` fields are `format: uuid`, unless the field documents another id kind           |

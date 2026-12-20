---
paths:
  - "apps/api/src/routes/**"
  - "packages/schemas/**"
  - "openapi.json"
---

# Rule: API design

New and changed routes follow the shared API standard for every Blue Dots DPG: `docs/standards/api-standard.md`. Existing routes adopt it as they change.

- **CI:** the `API standard` workflow lints `openapi.json` against `.spectral.yaml` and fails on findings your PR adds, then fails on breaking changes (oasdiff) against the base branch. Regenerate `openapi.json` with `pnpm --filter api spec:dump` before pushing.
- **Add only on `/api/v1`.** Removing or renaming a field, parameter or route, or making an input required, is breaking: add the new shape beside the old one, and deprecate the old one with `Deprecation` and `Sunset` headers.
- **Errors:** new error responses are RFC 9457 problem details (`application/problem+json`) with `code` and `request_id`, keeping `error` (the code) and `message` as aliases so existing callers keep working.
- **New create routes** (`POST` answering `201` or `202`) accept `Idempotency-Key`.
- **Lists** page with `limit` (max 100) and an opaque `cursor`, never `page` or `offset`.

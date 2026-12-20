<!-- Release and promotion PRs: write this with the `release-pr-notes` skill (`/plugin marketplace add Blue-Dots-Economy/bluedots-claude-plugins`, then `/plugin install bluedots-release-tools@bluedots`). -->

## Summary

<!-- What changed and why. -->

## Release Notes

<!--
User-facing changes in this release — delete this comment and list them, e.g.:
- Added the CSV export button to the dashboard
- Fixed OTP expiry on the login screen

If this PR has NO user-facing changes, add the `no-release-notes` label instead.
-->

## Breaking changes / config

<!-- Write `None.` if nothing applies. -->

## What users will notice

<!-- Write `None.` if nothing applies. -->

## Table change

<!-- Required when the PR touches schema or migration files (docs/standards/table-standard.md#sign-off-gate).
Otherwise delete this section, or write `No table change: <reason>` if CI asks for it. -->

ER diagram:

```mermaid
erDiagram
```

Data-model note: class, owner service, personal-data class per column, retention rule, why no existing table fits.

## Checklist

- [ ] Updated `README.md` / `CLAUDE.md` if setup or behavior changed (else add the `no-doc-update` label)

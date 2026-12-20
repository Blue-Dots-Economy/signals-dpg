#!/usr/bin/env bash
# Sign-off gate for table changes (Signals-DPG docs/standards/table-standard.md).
# A PR that touches schema or migration files must carry, in its description,
# either an ER diagram (a filled ```mermaid erDiagram block) or a line
# "No table change: <reason>".
# Inputs (env): SCHEMA_PATHS (extended regex), FILES (newline-separated paths),
# BODY (PR description). Exit 0 = pass, 1 = missing sign-off material.
set -euo pipefail

EXCLUDE='(/__tests__/|\.test\.[cm]?[jt]s$)'
touched=$(printf '%s\n' "${FILES:-}" | grep -E "$SCHEMA_PATHS" | grep -Ev "$EXCLUDE" || true)
if [[ -z "$touched" ]]; then
  echo "table-change-gate: no schema or migration files changed"
  exit 0
fi

body=$(printf '%s' "${BODY:-}" | tr -d '\r')

if printf '%s\n' "$body" | grep -Eq '^[[:space:]]*No table change:[[:space:]]*[^[:space:]]'; then
  echo "table-change-gate: PR says no table change, with a reason"
  exit 0
fi

# A filled diagram has at least one non-blank line between "erDiagram" and the
# closing fence. The PR template ships an empty one, which does not count.
filled=$(printf '%s\n' "$body" | awk '
  /^[[:space:]]*erDiagram[[:space:]]*$/ { inside = 1; next }
  inside && /^[[:space:]]*```/ { inside = 0; next }
  inside && NF > 0 { found = 1 }
  END { print found ? "yes" : "no" }')

if [[ "$filled" == "yes" ]]; then
  echo "table-change-gate: ER diagram present"
  exit 0
fi

echo "::error::This PR changes schema or migration files:"
printf '%s\n' "$touched" | sed 's/^/  /'
echo "Fill the '## Table change' section of the PR description: an ER diagram (mermaid erDiagram) and the data-model note,"
echo "then get approval from a code owner. If no table actually changes, add a line 'No table change: <reason>'."
exit 1

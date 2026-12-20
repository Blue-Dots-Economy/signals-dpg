#!/usr/bin/env bash
# API standard check (docs/standards/api-standard.md, "Checked in CI"):
# 1. lint openapi.json with .spectral.yaml and fail on findings new against the base branch;
# 2. oasdiff breaking-change diff against the base branch.
# Env: BASE_REF (base branch name). Run from the repo root after `git fetch` of the base.
set -euo pipefail

SPECTRAL_VERSION=6.17.1
OASDIFF_IMAGE=tufin/oasdiff@sha256:3ce818ff5adf0dd4eee27260360a058f49b2815683beadb94900cfca0f40072e
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if ! git show "origin/${BASE_REF}:openapi.json" > "$work/base.json" 2>/dev/null; then
  echo "api-standard: no openapi.json on ${BASE_REF}; every finding counts as new"
  echo '{"openapi":"3.0.3","info":{"title":"empty","version":"0"},"paths":{}}' > "$work/base.json"
fi
cp openapi.json "$work/head.json"

lint() {
  # spectral exits non-zero when it finds anything; the comparison decides.
  pnpm dlx "@stoplight/spectral-cli@${SPECTRAL_VERSION}" lint "$1" \
    --ruleset .spectral.yaml --format json --quiet > "$2" || true
  [[ -s "$2" ]] || echo '[]' > "$2"
}
lint "$work/base.json" "$work/base-findings.json"
lint "$work/head.json" "$work/head-findings.json"

status=0
node .github/scripts/api-standard-check.mjs "$work/base-findings.json" "$work/head-findings.json" || status=1

ignore=()
if [[ -f .oasdiff-ignore.txt ]]; then
  cp .oasdiff-ignore.txt "$work/ignore.txt"
  ignore=(--err-ignore /work/ignore.txt)
fi
if ! docker run --rm -v "$work:/work:ro" "$OASDIFF_IMAGE" breaking \
  /work/base.json /work/head.json --fail-on ERR --format githubactions ${ignore[@]+"${ignore[@]}"}; then
  echo "::error::Breaking API change against ${BASE_REF}. Ship it as /v2 beside /v1, or list an intended break in .oasdiff-ignore.txt with a reason."
  status=1
fi
exit "$status"

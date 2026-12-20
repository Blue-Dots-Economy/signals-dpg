// Fails a PR on API-standard findings it adds (docs/standards/api-standard.md,
// "Checked in CI"). Usage: node api-standard-check.mjs <base-findings.json> <head-findings.json>
// Inputs are `spectral lint -f json` outputs. Findings already on the base branch
// are reported as a count only: existing routes adopt the standard as they change.
import { readFileSync } from "node:fs";

const load = (file) => {
  const text = readFileSync(file, "utf8").trim();
  return text ? JSON.parse(text) : [];
};
// Array indices shift when a parameter or response is added, so they are not part
// of the identity; the message keeps findings on different array entries apart.
const key = (f) =>
  [
    f.code,
    f.path.filter((p) => !/^\d+$/.test(String(p))).join("/"),
    f.message,
  ].join(" | ");
const errors = (list) => list.filter((f) => f.severity === 0);

const base = new Set(errors(load(process.argv[2])).map(key));
const head = errors(load(process.argv[3]));
const added = head.filter((f) => !base.has(key(f)));

console.log(
  `api-standard: ${head.length} finding(s) on this branch, ${added.length} new.`,
);
for (const f of added) {
  console.log(`::error title=${f.code}::${f.path.join(".")}: ${f.message}`);
}
process.exit(added.length > 0 ? 1 : 0);

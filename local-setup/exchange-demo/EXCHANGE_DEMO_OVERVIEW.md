# Blue Dots Exchange demo: setup overview

Two Blue Dots instances run side by side on one machine. Instance B publishes job
postings in its own version of the job-posting schema. Instance A copies them,
converts them into its own schema with a mapping file, and shows them to its
users, marked as coming from B. Personal details never leave B.

The step-by-step guide is `EXCHANGE_DEMO_RUNBOOK.md` in this folder.

## Instance A

| Item | Value |
|---|---|
| Exchange id | `exchange-a.local` |
| Portal (web app) | http://localhost:5173 |
| Signals API | http://localhost:2742 |
| Search | http://localhost:3100 |
| Exchange Adapter | http://localhost:8092 |
| Front door (public exchange address) | https://localhost:8443 (inside Docker: `https://exchange-a.local`) |
| Database container | `signals-postgres` |
| Schema file | `local-setup/schemas/network.a.json` (the reference schema from `bluedots-schemas`, branch `feat/ncs-network-schema`) |
| Serves (`SERVED_DOMAINS`) | `blue_dot/seeker` and `blue_dot/provider`: job seekers create profiles, employers publish job postings |
| Job posting type in its schema | `job_posting_1.0` |
| Shows from other exchanges | Job postings (`provider`): copies from B, read-only, listed next to A's own postings |
| Advertises to other exchanges | `blue_dot/seeker/profile_1.0` and `blue_dot/provider/job_posting_1.0` |
| Agreement | B is a **source**: A may copy B's job postings, converted with the mapping file |

## Instance B

| Item | Value |
|---|---|
| Exchange id | `exchange-b.local` |
| Portal (web app) | http://localhost:3000 |
| Signals API | http://localhost:2743 |
| Search | http://localhost:3101 |
| Exchange Adapter | http://localhost:8093 |
| Front door | https://localhost:8444 (inside Docker: `https://exchange-b.local`) |
| Database container | `signals-b-postgres` |
| Schema file | `local-setup/schemas/network.b.json` (the reference schema with a changed job posting) |
| Serves (`SERVED_DOMAINS`) | `blue_dot/provider`: employers publish job postings here |
| Job posting type in its schema | `job_posting_2.0` |
| Advertises to other exchanges | `blue_dot/provider/job_posting_2.0` only |
| Agreement | A is a **requester**: A may ask B for its job postings |

## How the two connect

```mermaid
sequenceDiagram
  participant B as Instance B (job_posting_2.0)
  participant A as Instance A (job_posting_1.0)
  Note over A,B: 1. Each network admin publishes its exchange in the console
  A->>B: 2. aggregator console: A requests job_posting_2.0, with the mapping file
  Note over B: 3. B's network admin approves, then B tells A
  A->>B: 4. Sync: signed request for B's job postings
  B-->>A: Public fields and safe masks only, in B's schema
  Note over A: 5. Mapping converts each posting to job_posting_1.0
  Note over A: 6. A checks each against its own schema, stores the valid ones
  Note over A: 7. A's portal shows them, marked "from exchange-b.local"
```

| Step | What happens |
|---|---|
| Handshake | Each instance registers itself, publishes signed documents (identity, keys, the schemas it offers) and checks the other's documents |
| Agreement | A's network admin requests B's job postings in A's aggregator console; B's network admin approves in B's. Each agreement covers one direction and named schemas |
| Sync | A's Adapter asks B for its job postings (every 15 minutes, or at once on request). B answers in its own schema. |
| Conversion | A's Adapter runs the mapping file on each posting |
| Storage | A's search service checks each converted posting against A's schema. A posting that does not fit is rejected; the rest are stored as copies, kept for one hour and refreshed by each sync. |
| Display | A's portal lists the copies with a globe icon ("from exchange-b.local" on hover). They have no actions (apply, connect). |

## Transformations: B's job posting to A's

Compare the same posting (**Tailor, Mysuru Textiles**) in B's portal (http://localhost:3000) and A's portal (http://localhost:5173), Providers tab. Only the rows marked **Visible** look different on screen; the other renamed fields keep the same label.

| B (`job_posting_2.0`) | A (`job_posting_1.0`) | Conversion | On screen (B → A) |
|---|---|---|---|
| `employmentType`: `FULL_TIME`, `PART_TIME`, `CONTRACT`, `INTERNSHIP`, `FREELANCE`, `APPRENTICESHIP`, `FLEXIBLE`, `NOT_AVAILABLE` | `natureOfJob`: `Full-time`, `Part-time`, `Contract`, `Internship`, `Freelance`, `Apprenticeship`, `Flexible`, `Not Available` | Renamed, and each value converted | **Visible:** Employment Type: FULL_TIME → Nature of Job: Full-time |
| `sector`: `GOVERNMENT` / `PRIVATE` | `isGovernmentJob`: `true` / `false` | A value list converted to yes/no | **Visible:** Sector: PRIVATE → Government Job: No |
| `salary`: `{min, max, currency}` | `salaryMin`, `salaryMax` | One object split into two fields; `currency` is not kept | **Visible:** one field (Minimum · Maximum · Currency) → two fields (min, max) |
| `contactPhone` (private) | `hiringManagerPhoneNumber` (private) | Renamed; held back by B in this version | **Visible:** shown as a mask on B → not shown on A |
| `contactEmail` (private) | `hiringManagerEmail` (private) | Renamed; held back by B in this version | **Visible:** shown as a mask on B → not shown on A |
| `employerName` | `jobProviderName` | Renamed | Same label: Company Name (card title) |
| `jobRole` | `role` | Renamed | Same label: Role |
| `numberOfOpenings` | `positions` | Renamed | Same label: Open Positions |
| `externalJobId` | `ncsJobId` | Renamed | Same label: NCS Job ID |
| `workLocation` (private) | `jobProviderLocation` (private) | Renamed; arrives as a mask, e.g. `M***` | Same label: Job Location |
| `contactPersonName` (private) | `hiringManagerName` (private) | Renamed; arrives as a mask, e.g. `R***` | Same label: Hiring Manager Name |
| Every other field | Same name | Passed through | Same label |

### Other points to show in a demo

| Point | Where to see it |
|---|---|
| **Each portal uses its own card layout** | A's card shows **Government Job**; B's card does not show **Sector** |
| **Where a posting comes from** | On A, the card has a globe icon; hovering it shows **from exchange-b.local**. On B, the same posting has no icon (it is B's own). |
| **A posting that cannot be converted is not copied** | **Nurse** is on B but **not on A**: its employment type `APPRENTICESHIP` is left out of the mapping on purpose, so A rejects it. Pasting `job_posting_2.0_v2.yaml` in A's console (**Data flow** → **Edit**) fixes it |
| **Copies are read-only** | On A, the copied postings have no Apply or other actions |
| **Filter by source** | On A, Filters → Source picks **This exchange**, **Other exchanges** or both for job postings |

## The mapping file

| Item | Value |
|---|---|
| Example in the repository | `exchange-adapter/deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0.yaml`: its text is pasted in the console |
| Where it lives once saved | On A's front door, as a new file `mappings/exchange-b.local/job_posting_2.0-<UTC time>.yaml`; **Data flow** → **View** shows it |
| Written by | The operator of the instance that receives the copies (A), in the console's mapping editor |
| Language | JSONata expressions inside YAML |

### When it is used

| Stage | What happens to the mapping |
|---|---|
| Writing | A's operator compares B's published schema with A's own and writes the mapping in the console editor (paste or type, JSON or YAML) |
| Check and Test | **Check** compiles it; **Test on a sample record** runs it on one record and checks the result against A's schema. The command-line `maptest` does the same from the exchange-adapter folder |
| Agreement (A's request, approved by B) | The mapping is saved on A's front door and the request records which mapping applies to which schema. B never sees it and does not run it |
| Every sync | A's Adapter reads the saved file and runs it on each of B's postings. A changed mapping is a new file, read at once |

### The file

```yaml
required:
  - check: "$exists(record.item_state)"
    message: "a job posting needs item_state"
  - check: "$exists(record.item_state.jobRole)"
    message: "a job posting needs jobRole"
response: |
  (
    $s := record.item_state;
    $renamed := ["employerName", "workLocation", "contactPersonName", "contactPhone", "contactEmail",
                 "jobRole", "numberOfOpenings", "employmentType", "externalJobId", "salary", "sector"];
    $types := {"FULL_TIME": "Full-time", "PART_TIME": "Part-time", "CONTRACT": "Contract",
               "INTERNSHIP": "Internship", "FREELANCE": "Freelance",
               "FLEXIBLE": "Flexible", "NOT_AVAILABLE": "Not Available"};
    {
      "item_state": $merge([
        $sift($s, function($v, $k) { $not($k in $renamed) }),
        {
          "jobProviderName": $s.employerName,
          "jobProviderLocation": $s.workLocation,
          "hiringManagerName": $s.contactPersonName,
          "hiringManagerPhoneNumber": $s.contactPhone,
          "hiringManagerEmail": $s.contactEmail,
          "role": $s.jobRole,
          "positions": $s.numberOfOpenings,
          "natureOfJob": $lookup($types, $s.employmentType),
          "ncsJobId": $s.externalJobId,
          "salaryMin": $s.salary.min,
          "salaryMax": $s.salary.max,
          "isGovernmentJob": $exists($s.sector) ? $s.sector = "GOVERNMENT" : undefined
        }
      ]),
      "item_locations": record.item_locations
    }
  )
```

### What each part does

| Part | Meaning |
|---|---|
| Input | `record` is one posting as B shares it: `item_state` holds B's public fields and its safe masks, `item_locations` its map points |
| `required` | Checks every posting must pass before conversion. A posting that fails one is skipped; the rest of the page continues. |
| `$s := record.item_state` | Short name for B's fields |
| `$renamed` | B's fields that are converted below; they are removed from the output |
| `$types` | Lookup table from B's employment types to A's values of `natureOfJob` |
| `$sift(...)` | Keeps every field B has that is not in `$renamed` (fields with the same name on both sides) |
| The object after it | Builds A's fields from B's: renames, the `$types` lookup, the salary split, and `isGovernmentJob` from `sector` |
| `$merge([...])` | Joins the kept fields and the built fields into A's `item_state` |
| `item_locations` | Map points passed through unchanged |
| Output | A posting in A's field names, stored as `job_posting_1.0` |

A value with no entry in `$types` gives no `natureOfJob`. A's schema requires `natureOfJob`, so A rejects that posting as `SCHEMA_INVALID`. The mapping leaves out `APPRENTICESHIP` on purpose and the demo data includes one such posting, so a sync reports `accepted=2 … rejected=1`.

## What is shared and what never leaves B

| Data | Shared with A? |
|---|---|
| Public fields (role, employer, openings, salary, job type…) | Yes |
| Private name and location fields | Only as a first-letter mask (`R***`, `M***`) |
| Phone, email, government id | Not in this version. Contact details will become available through actions (apply, connect) in a later release. |
| Map points | Yes, moved 100–250 m from the real address, with no place names |
| Who created the record | Never; copies are owned by a system user on A |
| Profiles of people 18 or under, or of unknown age | Never, in domains whose schema requires guardian consent (`guardian_consent_required: true`). Both demo schemas set it to `false`, so this rule is not exercised in the demo. |
| Copies A holds from B | Never passed on: A advertises and shares only what it serves itself |

## Key terms

| Term | Meaning |
|---|---|
| Exchange | One instance's gateway to other instances: its Adapter, front door, registry and signing keys |
| Pack | One schema an exchange offers, e.g. `https://exchange-b.local/schemas/blue_dot/provider/job_posting_2.0/attributes.yaml` |
| Advertised packs | The packs an exchange offers, listed at `/.well-known/schema-packs.json`: only what it serves itself |
| Handshake | In the aggregator console: each network admin publishes its exchange; one sends a request, the other approves it |
| Agreement | One instance's approval of another, per direction (`source`: copy from it; `requester`: it may ask), for named packs |
| Mapping | The file that converts another exchange's schema into this one's |
| Copy | Another exchange's record stored here, read-only, kept for one hour and refreshed by each sync |
| Exchange-only domain | A domain an instance does not serve but shows from other exchanges, as copies only (not used in this demo) |
| Sync | A's Adapter asking another exchange for its records and storing them as copies |

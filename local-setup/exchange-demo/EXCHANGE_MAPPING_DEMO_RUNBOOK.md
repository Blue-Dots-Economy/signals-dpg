# Exchange mapping demo runbook

Shows how exchange A stores exchange B's job postings in its own schema: the two
schemas, their differences, the mapping file that converts them, a dry run, and a
change to the mapping seen on A's portal.

## 0. Before you start

| Need | Detail |
|---|---|
| Both stacks running and connected | `EXCHANGE_DEMO_RUNBOOK.md` steps 1–8: B approved A's request with the mapping, B's test postings synced |
| A's embedding server running | Needed to index a newly copied posting (step 5) |
| Docker | The dry run uses the `golang:1.26` image; with Go installed, `go run` works the same |

Run everything from the exchange-adapter folder:

```bash
cd <parent>/exchange-adapter
F=deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0.yaml
F2=deploy/exchange/mappings/exchange-a.local/exchange-b.local/job_posting_2.0_v2.yaml
mkdir -p /tmp/mapdemo
```

## 1. Prepare the files

Each schema from its network config, and two of B's postings in the form B shares
them (phone, email and location labels are never shared, so they are removed).

```bash
S=../signals-dpg/local-setup/schemas
schema() { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(json.dumps([x for x in d['domains'] if x['id']=='provider'][0]['item_schemas'][sys.argv[2]]))" "$@"; }
schema $S/network.a.json job_posting_1.0 > /tmp/mapdemo/a-job-posting.json
schema $S/network.b.json job_posting_2.0 > /tmp/mapdemo/b-job-posting.json

rec() { docker exec signals-b-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$0"' "SELECT json_build_object('item_state', item_state::jsonb - 'contactPhone' - 'contactEmail', 'item_locations', (SELECT jsonb_agg(l - 'label') FROM jsonb_array_elements(item_locations::jsonb) l)) FROM items WHERE item_state->>'jobRole'='$1' AND item_id::text LIKE '19000000-%'"; }
rec Tailor > /tmp/mapdemo/tailor.json
rec Nurse  > /tmp/mapdemo/nurse.json
```

**Check:** `cat /tmp/mapdemo/nurse.json` shows `"employmentType": "APPRENTICESHIP"` and `"employerName": "Mysuru Hospital"`.

## 2. The two schemas, side by side

Prints only the fields that differ. Fields are paired by their label.

```bash
cat > /tmp/mapdemo/schema_diff.py <<'EOF'
import json, sys
a = json.load(open(sys.argv[1]))["properties"]
b = json.load(open(sys.argv[2]))["properties"]
title_a = {v.get("title"): k for k, v in a.items()}
print(f"{'B (job_posting_2.0)':28} {'A (job_posting_1.0)':28} label / difference")
for k, v in b.items():
    if k in a and a[k].get("enum") == v.get("enum") and a[k].get("type") == v.get("type"):
        continue
    other = k if k in a else title_a.get(v.get("title"))
    if other and a[other].get("type") == v.get("type") and a[other].get("enum") == v.get("enum"):
        note = f"renamed, same label: {v.get('title')}"
    elif other:
        note = f"values differ: {v.get('enum')} -> {a[other].get('enum')}"
    else:
        note = f"no field with label '{v.get('title')}' ({v.get('type')})"
    print(f"{k:28} {other or '-':28} {note}")
for k, v in a.items():
    if k not in b and v.get("title") not in {x.get("title") for x in b.values()}:
        print(f"{'-':28} {k:28} only in A: {v.get('title')} ({v.get('type')})")
EOF
python3 /tmp/mapdemo/schema_diff.py /tmp/mapdemo/a-job-posting.json /tmp/mapdemo/b-job-posting.json
```

**Check:**

```
B (job_posting_2.0)          A (job_posting_1.0)          label / difference
employerName                 jobProviderName              renamed, same label: Company Name
workLocation                 jobProviderLocation          renamed, same label: Job Location
contactPersonName            hiringManagerName            renamed, same label: Hiring Manager Name
contactPhone                 hiringManagerPhoneNumber     renamed, same label: Hiring Manager Mobile Number
contactEmail                 hiringManagerEmail           renamed, same label: Hiring Manager Email
jobRole                      role                         renamed, same label: Role
numberOfOpenings             positions                    renamed, same label: Open Positions
employmentType               -                            no field with label 'Employment Type' (string)
externalJobId                ncsJobId                     renamed, same label: NCS Job ID
salary                       -                            no field with label 'Annual Salary (INR)' (object)
sector                       -                            no field with label 'Sector' (string)
-                            natureOfJob                  only in A: Nature of Job (string)
-                            salaryMin                    only in A: Annual Salary (INR) min (number)
-                            salaryMax                    only in A: Annual Salary (INR) max (number)
-                            isGovernmentJob              only in A: Government Job (boolean)
```

All other fields have the same name, type and values in both schemas.

## 3. The mapping file

```bash
cat -n $F
```

A YAML file with two parts: `required` (checks before converting; a record that fails is skipped) and `response` (a JSONata expression that builds A's record from B's).

| Difference (step 2) | Lines | What the mapping does |
|---|---|---|
| A record without the basics | 11–15 | `required`: skip a record with no `item_state` or no `jobRole` |
| Same name in both schemas | 19–20, 26 | `$renamed` lists B's fields that change; every other field is copied as it is |
| 8 renamed fields | 28–34, 36 | `jobProviderName: $s.employerName`, `role: $s.jobRole`, … |
| `employmentType` → `natureOfJob` | 21–23, 35 | `$types` turns each of B's values into A's (`FULL_TIME` → `Full-time`) |
| `salary` object → `salaryMin`, `salaryMax` | 37–38 | Takes `min` and `max`; `currency` is not kept |
| `sector` → `isGovernmentJob` | 39 | `GOVERNMENT` → true, anything else → false |

## 4. Dry run

Runs the mapping on one record and checks the result against A's schema, as A does at each sync.

```bash
MT() { docker run --rm -v "$PWD":/src -v /tmp/mapdemo:/m -w /src golang:1.26 \
  go run ./cmd/maptest -mapping ${MAP:-$F} -record /m/$1.json -schema /m/a-job-posting.json; }
MT tailor
MT nurse
```

The first run downloads Go modules (about a minute). Ignore the `JSON mapper created successfully` log line.

**Check (Tailor):** `fits the target schema`, then the posting in A's fields: `"jobProviderName":"Mysuru Textiles"`, `"natureOfJob":"Full-time"`, `"isGovernmentJob":false`, `"salaryMin":180000`, `"salaryMax":240000`.

**Check (Nurse):**

```
does not fit the target schema:
  - natureOfJob is required
```

`APPRENTICESHIP` is a valid value in B's schema, but this mapping leaves it out of `$types` on purpose, so Nurse gets no `natureOfJob`, which A requires. This is why Nurse is on B's portal but not on A's.

## 5. Fix the mapping and see it on A

`$F2` (`job_posting_2.0_v2.yaml`) is the same mapping with `APPRENTICESHIP` added to `$types`:

```bash
diff $F $F2
MAP=$F2 MT nurse
```

**Check:** `diff` shows the `$types` line (and the header comment), then `fits the target schema`, with `"natureOfJob":"Apprenticeship"`.

Paste the new text in A's aggregator console. Each save is a new file that A reads
at once, so no restart is needed. In http://localhost:4100/console/exchange (sign in as
`netadmin@exchange-a.local`, `EXCHANGE_DEMO_RUNBOOK.md` step 6.2):
Exchange B **Open** → **Data flow** → **Edit**; replace the **Mapping** text with
the text of `job_posting_2.0_v2.yaml`, **Check**, **Save mappings**. Then sync:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:8092/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-b.local"}'
sleep 10; docker logs exchange-a-adapter 2>&1 | grep "exchange synced" | tail -3
```

**Check:**
- The console shows "Mappings saved.", and **Data flow** shows a new mapping file whose **View** has the `APPRENTICESHIP` line.
- The sync call answers `202`. A `409` means a sync is already running; try again a few seconds later.
- One of the log lines ends `accepted=1 … deleted=0 rejected=0 skipped=0`. With the 5-second sync of `EXCHANGE_DEMO_RUNBOOK.md` step 5.4, the automatic sync may apply it before yours, which then shows `unchanged`.
- A's portal (http://localhost:5173, Providers) lists **Nurse, Mysuru Hospital** with **Nature of Job: Apprenticeship**, marked with the globe icon.

## 6. Put the mapping back

Set the original text again, so the next demo starts with the rejection again:
in A's aggregator console, **Data flow** → **Edit** → paste the text of
`job_posting_2.0.yaml` → **Save mappings**. Then sync:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:8092/crawl/sync -H 'Content-Type: application/json' -d '{"exchangeId":"exchange-b.local"}'
sleep 10; docker logs exchange-a-adapter 2>&1 | grep -E "record rejected|exchange synced" | tail -6
```

**Check:**
- `record rejected … reason=SCHEMA_INVALID fields=[natureOfJob: required]`
- `exchange synced … deleted=1 rejected=1`: Nurse is removed from A (in the automatic sync, if it ran first)
- A's portal no longer lists Nurse, Mysuru Hospital; it can take up to 45 seconds (search cache)

## 7. Generating a mapping from the two schemas

Step 2's output shows what can be generated and what needs a person:

| Difference | Generated? | How |
|---|---|---|
| The 8 renamed fields | Yes | Same label in both schemas |
| `employmentType` values | Yes | Same values once case and `_`/`-` are ignored (`FULL_TIME` ↔ `Full-time`) |
| `APPRENTICESHIP` | Yes | Same value on both sides (`Apprenticeship`); `$F` leaves it out on purpose for the demo |
| `salary` → `salaryMin`, `salaryMax` | Partly | Sub-field labels (Minimum, Maximum) suggest it; a person confirms |
| `sector` → `isGovernmentJob` | No | Depends on meaning (`GOVERNMENT` = yes); a person writes it |

Whoever prepares the file, the dry run in step 4 checks it before it is used.

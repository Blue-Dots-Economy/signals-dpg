# Profile verification v2, phase 1: design

> **Implementation status (24 Dec 2026), read first.** Signed off on #1014, with these decisions after posting:
> - **Bulk verify (section 4.2–4.5) is ON HOLD** until the call on how it runs (worker, Kafka or within the request) and its limit. Do not build routes N1–N4, the bulk verify dialog, or `bulk_verify_max_profiles`. Bulk upload with verification (4.1) IS in.
> - **No history of signed records** is built now (section 2.7 stays open). It will be added later as a new column or table if product asks.
> - **Deprecated v1 columns:** `record_id`, `fields_to_check_again` still written in release 1 for rollback; `changed_fields`, `status_reason` no longer written; all dropped in release 2 (a later follow-up, not in these PRs).
> - **The aggregator reads profiles through `GET /api/v1/items`**, no longer the decrypt route. With `include=verification` and `reveal=private_state` its verification block carries the v2 fields of 3.2. Every row carries `verification_status` and `verified_fields` at the top level. The export takes the signed time from the block's `verified_at`, so there is no top-level `signed_at`. The attach route is unchanged.
> - Tasks: signals-dpg#1182 (storage, save, Signals routes), #1183 (participant and public screens), aggregator-dpg#1310 (popup, list, export, bulk upload), signals-search#254, adhoc-scripts#48, bluedots-e2e#88.


Builds on v1 (the v1 design is on signals-dpg#974). v2 lets a coordinator verify a profile one detail at a time, save part-way, remove a tick, and verify many profiles together, and shows which details are verified to the participant and to everyone browsing.

This document replaces the part 1 comment posted earlier on this story: part 1 (storage) is section 2 here, updated for the shared table and API standards that landed after it was posted.

**Contents:** 1. Scope · 2. Storage · 3. APIs · 4. Bulk upload and bulk verify · 5. Participant side · 6. Migrations and scripts · 7. Open questions · 8. Delivery

## 1. Scope

### 1.1 In phase 1

**Coordinator (aggregator-dpg portal):**
- **Verify field by field:** tick the details that are correct and save part-way. A profile is Verified once every required detail is verified.
- **Remove a tick** from a verified detail (called revoke in the APIs): one profile at a time, with no remark, on a live or a draft profile. The detail is "Not checked" again and can be ticked again at any time.
- **Tabs:** Needs Review and Verified, with counts.
- **"Fields verified" count** on Pending profiles, required details only ("3 of 4").
- **Row notes:** Not checked yet, To check, New detail to check, Updated · check again, Required detail missing, Draft · bulk upload only.
- **Bulk verify:** select profiles, preview them, untick any to leave out; every filled detail not yet verified is ticked. Runs in the background with progress and a summary.
- **Bulk upload with verification:** every filled detail of a row is ticked; a row missing a required detail stays Pending with its ticks.
- **List filters:** date joined, next to the existing profile status and activity filters. The "how the participant joined" filter (bulk upload, link, self sign-up) is dropped: it was not part of the requirement.
- **Export:** the verification status, the verified details and the signing time.

**Participant (Signals):**
- A status banner: waiting for verification (with "Go to field" for an empty required detail), sent for verification after editing a verified detail, or none once Verified.
- A tick on each verified detail on their profile and edit page, and a note on a detail they changed after it was verified.

**Everyone browsing (Signals):**
- A tick on each verified detail on list cards, the shared profile page and the map popup card.
- The Verified tick on map pins and clusters, and the "Verified only" filter (as v1).

### 1.2 Not in phase 1

| Item | Reason |
|---|---|
| Flagging a detail with a remark, the previous value ("Was"), the Waiting on participant tab, in-app notices | Flagging will be designed as its own feature that works on any profile detail, not only verification details, and verification will then use it. It has open product questions (which details can be flagged, who can flag). Until then, as in v1, a wrong tick is cleared by removing it or when the participant edits the detail |
| A remark on a removed tick, a stored "revoked" state | Kept simple: removing a tick only removes it. A remark comes with flagging |
| Bulk remove of ticks | Product: one profile at a time |
| "3 to check" with a number | The number needs each profile's values, which the list does not read (section 3.3). The list shows "To check"; the popup shows which details |
| QR code vs link filter | A QR code opens the same link, so both are stored as `link`. Telling them apart needs a change to the QR link |
| State and district filters | Not stored on profiles: a location is coordinates and a label. It needs a schema field or saved area names, plus a backfill |
| Filters on "Export selected CSV" | Today the export ignores the list's tab and filters. That is outside verification and stays as it is |
| Who verified each detail, shown per detail | Only the owning coordinator verifies and reads the popup, so it would repeat their own name. It is stored per detail, so it can be shown later |
| Verifiable credentials | Not in v2. The credential service's status list must be fixed before any credential work |

## 2. Storage

### v1 today

**Table `item_verification` (Signals): one row per signed record.**

| Column | What it holds |
|---|---|
| `record_id` | The signed record's id. Primary key |
| `network`, `domain`, `item_type`, `item_id` | The profile |
| `level`, `record_type`, `credential_service` | `verification`, `BlueDotsVerification`, `sunbird-rc` |
| `issuer_org_id`, `issuer_did`, `issuer_name` | The verifying organisation |
| `verified_by`, `source`, `upload_id` | The coordinator, `individual` or `bulk_upload`, and the upload |
| `record_status` | `active` (the current record), `superseded` (replaced by a later record), `invalid` (no longer valid) |
| `status_reason` | Why a record is `invalid`: `edited`, `retired`, `deleted` |
| `changed_fields` | Required fields whose edit made the record `invalid` |
| `fields_to_check_again` | Optional fields edited since signing, and fields filled in after signing |
| `attributes` | Copy of the signed map: `{field: {hash, required}}` |
| `normalisation_version`, `hash_key_version` | The rules and key the hashes were made with |
| `signed_record` | Exactly what Sunbird RC returned |
| `issued_at`, `signature_checked_at`, `created_at`, `updated_at` | Times |
| `created_by`, `updated_by`, `version` | Who created and last changed the row (`account:<uuid>` or `service:<client_id>`, set by the server), and the row version (1 on insert, plus 1 on every update). Added after v1 shipped, by the table standard work |

Every column already has a `COMMENT ON`. There is no foreign key to `items`.

**How it works:**
- Every Verify click signs every filled field and adds a row. The previous row becomes `superseded`, so a profile keeps a history of rows, and at most one is `active`.
- A required field edited makes the active record `invalid` and the profile Pending, and every tick goes.
- An optional field edited goes into `fields_to_check_again`, and the profile stays Verified.
- `items.verification_status` (`pending` | `verified`) is set in the same transaction. Lists, search, the map and the Verified tag read only this column.

### 2.1 In short

- `item_verification` holds **one row per profile**, created at the first tick.
- Each field's state is kept in the `attributes` map, as `valid: true` or `valid: false`.
- Ticks are saved **without signing**. **Golden rule: if the profile is Verified after the save, the record is signed; otherwise it is not** (section 2.5). The signed record is stored on the same row.
- Every change, including a reverify and a revoke, updates the same row.
- History of earlier signed records: open, waiting on product (section 2.7).

### 2.2 Table `item_verification` (Signals): one row per profile

| Column | What it holds |
|---|---|
| `id` | The row's own id, uuid v7. Primary key. Fixed for the life of the row |
| `network`, `domain`, `item_type`, `item_id` | The profile. `item_id` is unique. Foreign key to `items` on all four columns, `ON DELETE CASCADE` (as `profile_contact` does, because `items` is partitioned and its only unique key is the four columns) |
| `level`, `record_type`, `credential_service` | `verification`, `BlueDotsVerification`, `sunbird-rc` |
| `issuer_org_id`, `issuer_did`, `issuer_name` | The verifying organisation. Empty until first signed |
| `verified_by`, `source`, `upload_id` | The coordinator whose save produced the current signed record, `individual` or `bulk_upload`, and the upload. Empty until first signed |
| `record_status` | `pending` (not every required field is verified, so not signed) or `active` (every required field is verified, and signed) |
| `attributes` | Per-field state: `{field: {hash, required, valid, verified_by, verified_at}}` (section 2.3) |
| `needs_review` | `true` when the coordinator has a field to check on this profile (section 2.9) |
| `normalisation_version`, `hash_key_version` | The rules and key the hashes were made with |
| `signed_record` | Exactly what Sunbird RC returned. Empty while `pending` |
| `issued_at`, `signature_checked_at`, `created_at`, `updated_at` | Times. The first two are empty until first signed |
| `created_by`, `updated_by`, `version` | Kept as they are today. `updated_by` is set on every save, so it records who made the last change, including a save that signs nothing. `version` goes up on every update and is the row's ETag |

`record_status` and `items.verification_status` always agree (`active` = `verified`, `pending` = `pending`), and both are set in the same transaction.

**Release 1** (these PRs): new columns beside the deprecated v1 ones.

```mermaid
erDiagram
    items ||--o| item_verification : "has 0 or 1"
    items {
        text item_network PK
        text item_domain PK
        text item_type PK
        uuid item_id PK
        text verification_status "pending or verified"
        text_array verified_fields "NEW: verified detail names"
    }
    item_verification {
        uuid id "NEW: uuid v7, unique; primary key in release 2"
        text network FK
        text domain FK
        text item_type FK
        uuid item_id FK "unique: one row per profile"
        text record_status "pending or active"
        jsonb attributes "per detail: hash, required, valid, verified_by, verified_at"
        boolean needs_review "NEW"
        jsonb signed_record "empty while pending"
        timestamptz issued_at "empty while pending"
        text created_by
        text updated_by
        int version "ETag"
        text record_id "DEPRECATED"
        text_array fields_to_check_again "DEPRECATED"
        text_array changed_fields "DEPRECATED"
        text status_reason "DEPRECATED"
    }
```

**Release 2** (a later follow-up): the deprecated columns are dropped and `id` becomes the primary key.

```mermaid
erDiagram
    items ||--o| item_verification : "has 0 or 1"
    item_verification {
        uuid id PK "uuid v7"
        uuid item_id FK "unique"
        text record_status "pending or active"
        jsonb attributes
        boolean needs_review
        jsonb signed_record
        timestamptz issued_at
        text created_by
        text updated_by
        int version
    }
```

**The row's status** (section 2.5 says when signing happens):

```mermaid
stateDiagram-v2
    [*] --> pending : first tick saved
    pending --> active : every required detail verified, record signed
    active --> pending : a required detail edited, cleared or unticked
    active --> active : a ticked detail changed, record signed again
    pending --> [*] : profile retired or deleted
    active --> [*] : profile retired or deleted
```

**Changes from v1:**
- One row per profile instead of one per signed record, so `item_id` becomes unique.
- `record_id` is replaced by `id`, the row's own fixed id. The row exists before anything is signed, and each signing makes a record with a new id, so the primary key can no longer be the signed record's id. That id stays inside `signed_record`.
- `record_status` values become `pending` and `active`. `superseded` and `invalid` are no longer needed, and neither is `status_reason`, which only explained `invalid`.
- `changed_fields` and `fields_to_check_again` are dropped. Their job is done by each field's `valid` inside `attributes`, and by the new `needs_review` column (section 2.9).
- `attributes` gains `valid`, `verified_by` and `verified_at` for each field.
- The signature columns are empty until the profile is first signed.
- A foreign key to `items` is added. v1 had none.
- Every other column keeps its v1 name and meaning.
- These changes are made over two releases, so a rollback stays safe (section 2.8).

### 2.3 The `attributes` map

One entry per field the coordinator has verified.

| Key | Meaning |
|---|---|
| `hash` | Keyed hash of the value when it was verified. The value itself is never stored |
| `required` | Whether the field was required when it was verified |
| `valid` | `true`: the value has not changed since it was verified. `false`: the participant edited it after it was verified |
| `verified_by` | The coordinator who ticked this field: the acting org id, the same value v1 stores in the row's `verified_by` |
| `verified_at` | When the coordinator's save ticked this field. This is not the signing time, which is `issued_at` on the row |

`verified_by` and `verified_at` are kept per field because ticks are no longer signed one by one. They are the only record of who ticked which field, and when.

The database holds only `valid: true` or `valid: false`. The words the coordinator sees are labels the screens put on these states:

| State in the database | Label on screen |
|---|---|
| Entry with `valid = true` | Verified |
| Entry with `valid = false` | Updated · check again |
| No entry, whether or not the field has a value | Not checked |

**Revoke** deletes the field's entry, so the field shows "Not checked" again. No "revoked" state is stored, and the coordinator can tick it again at any time. Signing follows section 2.5.

Each detail's state:

```mermaid
stateDiagram-v2
    [*] --> NotAdded : detail empty
    [*] --> NotChecked : detail filled
    NotAdded --> NotChecked : participant fills it
    NotChecked --> NotAdded : participant clears it
    NotChecked --> Verified : coordinator ticks
    Verified --> CheckAgain : participant edits it
    CheckAgain --> Verified : coordinator ticks the new value
    Verified --> NotChecked : coordinator removes the tick
    CheckAgain --> NotChecked : coordinator removes the tick
    Verified --> NotAdded : participant clears it
    CheckAgain --> NotAdded : participant clears it
```

Whether a field with `valid = false` is required comes from the entry's `required`.

**Adding a field to the verification list later** (same rule as v1): the status is worked out on each save from the current `config.json` required list, and a config change does not change any profile by itself. Verified profiles stay Verified, and the new field shows "Not checked". The one-off script that marks such profiles for the coordinator (v1's new-field script, which used `fields_to_check_again`) is changed to work with this design.

### 2.4 A second copy for reading: `items.verified_fields`

**The verified fields are stored twice:** worked out from `attributes` (section 2.3), and written as a list of field names to `items.verified_fields`, next to `items.verification_status`.

- **Why it is needed:** the list view cards show a tick on each verified field, not only the Verified tag. So every profile in a list result needs its verified fields. Without the copy, each list request would have to join `item_verification` for every profile and work out the verified fields from `attributes` (entries with `valid = true`), which does not scale to large lists.
- **Why on `items`:** the list view comes from signals-search, which already joins `items` for every result and reads `verification_status` from it. The Signals fallback list and single profile reads read `items` too. A column on `items` is one more value from a row already being read: no extra join and no work on a read.
- **Who returns it:** signals-search's list response adds `verified_fields` to each result, next to `verification_status`, and so does the Signals fallback list.
- **Map:** pins and clusters show only the Verified tick, so `/markers` returns `verification_status` only. The popup card that opens from a pin loads its profile separately and gets `verified_fields` there.
- **How the two stay the same:**
  - `items.verified_fields` is written only by the same transaction that changes `attributes`, with the profile row locked.
  - It is never edited anywhere else.
  - Nothing works it out on a read.
- **The column:** `verified_fields text[] NOT NULL DEFAULT '{}'`, with a `COMMENT ON`. `items` is partitioned, so it is added by a custom migration, the way `custodian_org_id` was. A constant default needs no table rewrite, and the lock impact is checked before release, as the table rules ask for `items`.

### 2.5 When signing happens

> **Golden rule: if the profile is Verified after the save, the record is signed. Otherwise it is not.** (A save that changes no verified field signs nothing, as there is nothing new to sign.)

After each save, aggregator-dpg works out whether every currently required field will be verified. Hidden `x-show-if` fields are skipped. aggregator-dpg reads the current state and fresh hashes from Signals before signing.

**A participant edit between the read and the save:** the Signals write compares the hash of each field being ticked with the current value, under the row lock, and refuses the whole save if any differs (as v1's `DETAILS_CHANGED`). Nothing is saved, and the coordinator checks the new value.

| After the save | What happens |
|---|---|
| Not every required field is verified | Nothing is signed. `record_status = pending`, and `signed_record` is emptied |
| Every required field is verified, and the verified fields changed in this save (a field ticked or revoked, required or optional) | A record of **all verified fields**, required and optional, is signed. It is stored on the row, replacing the previous one. `record_status = active` |
| Every required field is verified, and the verified fields did not change | Nothing is signed |

A save that leaves the profile Pending never signs. It empties `signed_record` instead, so no stored signature vouches for a field that is no longer verified.

**What the signed record means:** it shows what the coordinator verified on its `issued_at` date, like a dated certificate. To know what is verified now, read each field's `valid`. This is why the record can stay after an optional field is edited (section 2.6).

What each coordinator action does once the profile is Verified:

| Coordinator action | Signed again? | Result |
|---|---|---|
| Verifies an optional field | Yes | A new record that includes the field. Stays `active` |
| Revokes an optional field | Yes | A new record without the field. Stays `active` |
| Revokes an optional field that is in "check again" | No | The entry is removed and the field becomes "Not checked". The record stays as it is: it never counted that field once its `valid` became `false` |
| Revokes a required field | No | `record_status = pending` and `signed_record` is emptied. Signing happens again only when every required field is verified again |

Every signing, the first one and every one after it, **updates the profile's one row**: the new signed record overwrites `signed_record`, and `issuer_*`, `verified_by`, `source`, `upload_id`, `issued_at` and `signature_checked_at` are overwritten with it. No new row is ever added, unlike v1, where each signing added a row and marked the old one `superseded`.

The ticks and the signed record are written by **one** Signals call, in one transaction with the profile row locked, so a failed signing saves nothing.

### 2.6 Edit and reverify

| What the participant changed | Result |
|---|---|
| A required field with an entry | `valid = false`. Only that tick goes. `record_status` and the profile become `pending`, and `signed_record` is emptied |
| An optional field with an entry | `valid = false`. Only that tick goes. The status and the signed record stay. The record still holds the field's old hash, which cannot vouch for the new value, and nothing counts a field with `valid = false` as verified |
| A field with an entry is cleared | The entry is removed. If the field is required, the profile becomes `pending` as above |
| A field without an entry gets a value | The field stays "Not checked", and `needs_review` becomes `true` |

Every save in this table also works out `needs_review` again (section 2.9).

**Reverify:** the coordinator ticks the field again. The entry gets:
- the current hash;
- `valid = true`;
- a new `verified_by` and `verified_at`.

Signing then follows section 2.5.

### 2.7 History of earlier signed records: open

**Open, waiting on product:** whether earlier signed records need to be kept at all. Until that is answered, nothing in this design keeps them: each signing overwrites `signed_record` on the row.

If product says yes, the storage has to follow the table standard, which has no room for the separate history table proposed earlier:
- The standard allows no new history or audit tables. History goes to the event pipeline (the outbox, planned in signals-dpg#1024).
- A ledger is insert only, so "keep the latest 3 and delete older ones" is not allowed in one.

The ways that fit the standard:
1. **On the row:** a `previous_signed_records` jsonb column on `item_verification`, holding at most the 2 records before the current one. It is current state on the entity, not a history table, and is overwritten on each signing in the same transaction.
2. **As events:** each signed record is published as an event once the outbox exists, and nothing extra is kept in Signals. Reading "the last 3" back is then the event pipeline's job.

Option 1 is the likely choice if product wants the records kept, because it works without waiting for the outbox. The v1 rows that would feed it (`superseded` rows) are kept until release 2 (section 2.8), so the answer can still use them.

### 2.8 Retire, delete, and v1 data

- **Retire:** the row is removed, as the profile's other personal details are cleared then. Retire is final, so a retired profile never comes back.
- **Delete:** the row is removed by the foreign key's `ON DELETE CASCADE` when the profile row is deleted.

**v1 data.** v1 is released, so the table is changed in two releases, as the table rules ask (expand, then contract). A rollback after the first release must still work with v1 code.

**Release 1 (expand), in the migration before the new code starts:**
- Add `id` (uuid v7, `NOT NULL`, unique) and `needs_review` (`boolean NOT NULL DEFAULT false`), with comments.
- Make the signing columns nullable (`issuer_*`, `verified_by`, `source`, `signed_record`, `issued_at`, `signature_checked_at`), so a row can exist before anything is signed.
- Allow `pending` in `record_status` next to the v1 values.
- Replace the unique index on `item_id` for `active` rows with one for `pending` or `active` rows. This keeps one current row per profile, and still lets v1 code add `superseded` and `invalid` rows after a rollback.
- Add the foreign key to `items`, after removing any row whose profile no longer exists.
- Fill the new shape for each profile's `active` row:
  - `attributes` gets `valid = true`, `verified_by` and `verified_at` from the row;
  - fields in `fields_to_check_again` get `valid = false` if they have an entry, and no entry otherwise;
  - `needs_review = true` where `fields_to_check_again` is not empty (v1 signs every filled field, so no other field can be waiting).
- Fill `items.verified_fields` for every profile with an `active` row.
- `superseded` and `invalid` rows are left untouched. v2 code reads only `pending` and `active` rows.

**Release 1 code also keeps v1's columns in step**, so v1 code still reads correct values if it is rolled back:
- `record_id`: the signed record's id once signed; until then, the row's `id`.
- `fields_to_check_again`: the fields that make `needs_review` true on an `active` row.
- `record_status`: `pending` or `active`. v1 code reads only `active` and `invalid` rows, so a `pending` row shows as Pending, which is right.
- `changed_fields` and `status_reason` are no longer written. v2 never makes an `invalid` row.

**Rolling back release 1:** before v1 code starts again, delete the v2-only `pending` rows (`DELETE FROM item_verification WHERE record_status = 'pending'`). v1 never had part-way ticks, so these rows mean nothing to it, and their profiles already read Pending; without this step the unique index on pending or active rows would stop v1 from verifying those profiles. `id` has a database default that makes a uuid v7, so rows v1 inserts after a rollback still get an id. When a row goes `pending`, every signing column is cleared with `signed_record`.

**Release 2 (contract),** once release 1 is settled and nobody needs to roll back:
- Stop writing `record_id` and `fields_to_check_again`.
- Delete `superseded` and `invalid` rows, or move them as the history answer decides (section 2.7).
- Make `id` the primary key, and drop `record_id`, `changed_fields`, `fields_to_check_again` and `status_reason`.
- Allow only `pending` and `active` in `record_status`, and make `item_id` unique.
- Make the signing columns `NOT NULL` again when `record_status = active`, as a check constraint.

A profile that has only `superseded` or `invalid` rows gets a new row at its first v2 tick. It had no ticks in v1 either, so nothing is lost.

### 2.9 The `needs_review` column

**What it is:** `true` when the coordinator has something to check on the profile. The coordinator's **Needs Review** tab lists live profiles with no `pending` or `active` `item_verification` row (nothing checked yet) or with `needs_review = true`.

A profile needs review when at least one of its verification fields:
- has a value but no entry in `attributes` (shown as "Not checked", or "New" on a Verified profile); or
- has an entry with `valid = false` (shown as "Updated · check again").

A profile whose filled fields are all ticked, and which is only missing a required field, does not need review: the participant has to add the detail, not the coordinator.

**Why a new column is needed:**
- `attributes` holds only the fields the coordinator ticked. It has no entry for a field that is filled but was never ticked, so on its own it cannot show that such a field is waiting. A Verified profile with an unticked optional field, or one where the participant later fills a new field, looks the same in `attributes` as a profile with nothing left to check.
- Finding those fields on every list load would mean reading every profile's values and comparing them with `attributes`. That does not scale to large lists, and private values are encrypted, so the database cannot read them at all.
- A save already has the whole profile, private values included. So the save works out the answer once and stores it, and the list reads one indexed value.
- Adding entries for unticked fields to `attributes` was considered instead. It would change what an entry means (today: the coordinator ticked this field), so signing, `items.verified_fields` and the edit check would all have to skip those entries, and the list would still have to search inside each profile's `attributes`.

**Who sets it,** always in the same transaction that changes the profile or its row:
- the coordinator's save and bulk verify, after the ticks and revokes (a revoke leaves a filled field with no entry, so it sets `needs_review`);
- the participant's save, in the edit check (for example, filling a new field or editing a ticked one makes it `true`);
- bulk upload, when it creates the row;
- the one-off script for a field added to the verification list (section 2.3).

It is never set anywhere else, and nothing works it out on a read.

**Index:** a partial index on `item_id` where `needs_review` is true, for the Needs Review tab and its count.

### 2.10 Moving a profile to another custodian

Every profile has a custodian: the organisation that looks after it (`items.custodian_org_id`). Signals has a route to move one profile to another custodian, called only by aggregator-dpg. aggregator-dpg does not use it yet.

**On a move, the verification stays as it is:** the ticks, `needs_review`, the signed record and the status do not change.
- The ticks are still true: the earlier organisation checked those values, and the signed record names it as the issuer.
- The new custodian's coordinators see the ticks with who made them, and can tick or revoke from then on.
- The move route needs no change for this.

### 2.11 Table standard

`item_verification` already meets the standard's metadata rules: `created_by`, `updated_by`, `version` and a `COMMENT ON` for every column. v2 adds:

| Rule | How v2 meets it |
|---|---|
| Class | `entity`, owned by signals-dpg (already listed in `table-classes.json`) |
| Primary key uuid v7 | `id` (section 2.2) |
| Natural unique key in the database | `item_id` unique (partial in release 1, full in release 2) |
| Foreign key, with an index starting with it | Four-column foreign key to `items`. The index on `item_id` covers it |
| `COMMENT ON` every column | New and changed columns get comments: `id`, `needs_review`, the new `record_status` values, the new `attributes` keys, `items.verified_fields` |
| No nullable booleans | `needs_review` is `NOT NULL DEFAULT false` |
| JSON | `attributes` and `signed_record` are `jsonb`, and neither stands in for a foreign key |
| Expand, then contract | Two releases (section 2.8) |
| Changes to `items` | Custom migration and a lock-impact check (section 2.4) |
| History | No history table (section 2.7) |

**Personal data class per column:**
- `attributes` and `signed_record`: **private**. They hold keyed hashes of profile values, never the values themselves. A keyed hash cannot be reversed without the key, but it is still derived from private values, so they are never copied to events, logs, metrics or the search index.
- `items.verified_fields`: **public**. Field names only, shown on public cards.
- `issuer_*`, `verified_by`, `created_by`, `updated_by`: **none**. Organisation ids and names, and service or account ids.
- Every other column: **none**.

**Retention:** a row is kept while its profile exists. It is deleted when the profile is retired, and by the foreign key when the profile is deleted. Nothing is anonymised.

**Pull request:** the change goes through the sign-off gate, with a `## Table change` section holding the ER diagram of `item_verification` and `items`, the data-model note (class, owner, the data classes above, retention, and why no existing table fits), and approval from the tech lead or architect.

### 2.12 The edit check

v1 recomputes the hash of every verification field on every save. v2 checks only what the save can have changed:
- **Fields in the change:** for each verification field in the submitted change, hash the new value and compare it with that field's stored hash. A field that was not sent cannot have changed. A field that was sent has not necessarily changed (the edit page sends the whole form on every save), so the hash comparison decides it.
- **Fields hidden by the change:** a verification field whose `x-show-if` depends on a field in the change. It can lose its tick without being sent (for example, changing the category hides it).

Every profile edit (the web form, voice and aggregator-dpg calls, bulk upload re-runs) goes through the one shared save in Signals, so the change is always known there.

What the save does to each field is in section 2.6:
- a field with an entry that was edited gets `valid = false`; if it is required, the profile becomes Pending and `signed_record` is emptied;
- a field with an entry that was cleared loses its entry;
- a field without an entry that gets a value stays "Not checked".

The save then works out `needs_review` again, in the same transaction. Every field edited in one save, required and optional, is handled.

## 3. APIs

Every route here follows the shared API standard. Two of its rules shape this part:
- CI fails a breaking change. Existing routes change only by adding: no field becomes required, and no response field is removed or becomes nullable. A replaced field stays, filled with its nearest meaning, and is marked deprecated.
- Errors are problem details with a snake_case `code`, keeping the old `error` / `message` as aliases.

### 3.1 The verify save (tick and revoke)

One save carries both ticks and revokes, on the two existing routes. No new route is needed.


```mermaid
sequenceDiagram
    actor C as Coordinator
    participant A as aggregator-dpg
    participant S as Signals
    participant R as Credential service
    C->>A: Open Verify
    A->>S: GET /items (include=verification, reveal=private_state)
    S-->>A: values, each detail's state
    A-->>C: popup + ETag
    C->>A: Save {verify, revoke} + If-Match + Idempotency-Key
    A->>S: read current state
    alt changed since the popup opened
        A-->>C: 412, popup reloads
    end
    opt Verified after this save and the ticked details changed
        A->>R: sign all ticked details
        R-->>A: signed record
    end
    A->>S: attach {verify: hashes, revoke, signed_record?}
    S->>S: lock profile, check custodian, compare hashes
    alt a ticked detail changed meanwhile
        S-->>A: 409 details_changed
        A-->>C: popup reloads
    else
        S->>S: write ticks, status, signed record, verified_fields, needs_review
        S-->>A: status, verified_fields
        A-->>C: ticks and tag updated
    end
```

**Popup → aggregator-dpg: `POST /v1/participants/:item_id/verify`**

```
If-Match: "<screen ETag>"
Idempotency-Key: <one per save; the same key on a retry>
{ "verify": ["name", "dob"], "revoke": ["phone"] }
```

- `verify` (new, optional): details newly ticked in this save. `revoke` (new, optional): ticked details unticked in this save.
- The popup sends only what the coordinator changed. A detail already ticked and left alone is not sent; sending it anyway changes nothing.
- A detail cannot be in both lists. A revoke of a detail with no tick is ignored.
- Bulk verify and bulk upload also send explicit lists: the worker builds them from the state it reads.
- With neither list, the route keeps its v1 meaning (tick every filled detail not yet ticked). This is kept only because an existing route cannot gain a required field; the portal never sends an empty save.

aggregator-dpg then:
1. Reads the current state from Signals and checks `If-Match` (section 3.2 says what the ETag covers). On a mismatch it answers 412, and the popup reloads.
2. Works out the ticked details after this save. If every required detail is ticked and either the ticked details changed or the profile is not Verified yet, it signs a record of **all** ticked details, required and optional. Otherwise it signs nothing (the golden rule). The second case covers a Pending profile whose required details are already all ticked, for example after a required detail left the config.
3. Calls Signals attach with each ticked detail's current hash and, when signing, the record. It passes an `Idempotency-Key` derived from its own key and the attach body. A retry whose first attempt never finished reads the state again first: if the first attempt already landed, the ticked set no longer changes, so nothing is signed and Signals answers 200 with no change.

Response `200`:

```
{ "status": "pending" | "verified",
  "verified_at": "<time of this save>",
  "signed": true | false,
  "signed_at": "<signing time>" | null,
  "verified_fields": ["address", "dob", "name", "phone"] }
```

- `pending` is a new value of `status` (a new enum value is not a breaking change).
- `verified_at` stays non-null and now means the time of this save. `signed`, `signed_at` and `verified_fields` are new.
- The popup updates the ticks and the tag from this response, with no second read.

Errors (problem details):

| Status | `code` | When |
|---|---|---|
| 400 | `invalid_request` | A detail in both lists, or not a verification detail of this profile |
| 404 | `not_found` | Not the coordinator's profile (not its custodian), or no such profile |
| 409 | `details_changed` | The participant changed a detail being ticked between the read and the save, or the state moved |
| 409 | `not_verifiable` | The profile is not live, or is a draft and the save ticks something outside its own bulk upload (a save that only removes ticks is allowed on a draft), or verification is off for the domain |
| 412 / 428 | `precondition_failed` / `precondition_required` | `If-Match` does not match / is missing |
| 422 | `missing_value` | A detail in `verify` has no value |
| 503 | `verification_unavailable` | Signing or Signals unavailable after retries |

`missing_required` and `nothing_to_check` are no longer returned: saving part-way is allowed, and a save that changes nothing answers 200 so a retry stays harmless. Both codes stay in the catalogue.

**aggregator-dpg → Signals: `POST /api/v1/aggregator/item/verification/attach`**

```
Idempotency-Key: <from aggregator-dpg>
{ "item_id": "...", "source": "individual" | "bulk_upload", "upload_id": null,
  "verify": { "phone": "<hash>", "address": "<hash>" },
  "revoke": ["email"],
  "signed_record": { ... } }
```

- `verify` and `revoke` are new and optional. `signed_record` becomes optional.
- With neither list, the route keeps its v1 meaning: a signed record of every filled detail.

Signals, in one transaction with the profile row locked:
1. Checks the acting org is the profile's custodian (otherwise 404), and the profile can be verified.
2. Compares each hash in `verify` with the current value. Any difference refuses the whole save (409 `details_changed`).
3. Applies the ticks (`valid = true`, `verified_by`, `verified_at`) and the revokes (the entry is deleted).
4. Checks the golden rule: a `signed_record` is present exactly when the profile is Verified after the save and the ticked details changed, and it holds exactly the ticked details with their current hashes. Otherwise 409 `details_changed`, and aggregator-dpg reads again.
5. Writes `attributes`, `record_status`, `signed_record` (emptied when Pending), `items.verification_status`, `items.verified_fields`, `needs_review`, `updated_by` and `version`, and keeps v1's columns in step during release 1 (section 2.8).

Response: `201` when something changed, `200` on a replay or a save that changes nothing.

```
{ "record_id": "...", "item_id": "...", "status": "pending" | "verified",
  "verified_at": "...", "verified_by": "...",
  "superseded_record_id": null,
  "signed": true | false, "verified_fields": [...], "version": 7 }
```

- `record_id` stays a required string: the signed record's id once signed, otherwise the row's id (the same value release 1 keeps in step).
- `superseded_record_id` stays and is deprecated. `signed`, `verified_fields` and `version` are new.
- Errors become problem details, keeping `error` (today's code) and `message` as aliases: `details_changed`, `not_verifiable`, `verification_not_enabled`, `item_not_found_or_forbidden`, `invalid_record` (400), `acting_org_type_not_allowed` (403), `issuer_unreachable` (503).

**Retry rule:**
- aggregator-dpg always sends `Idempotency-Key`. The same key with the same body returns the first response; with another body, 422. On Signals, a second request with the same key while the first is still running waits on the profile row lock and then returns the first response. The aggregator route answers 409 while its first request is still running (its own Redis marker).
- A call without a key that carries the signed record already on the row is a replay and answers 200. A stale signed record, one a later save has moved past, fails the golden-rule check (409 `details_changed`).
- `record_not_active` is no longer produced. aggregator-dpg already treats it as `details_changed`, so callers see no change.

**Examples** (4 required details: name, dob, phone, address; 1 optional: email):

| # | Situation | Popup sends | Result |
|---|---|---|---|
| 1 | New profile, all 5 ticked | `verify: [name, dob, phone, address, email]` | Verified, signed (all 5) |
| 2 | New profile, name and dob ticked (part-way) | `verify: [name, dob]` | Pending, not signed |
| 3 | Later, phone and address ticked | `verify: [phone, address]` | Verified, signed (the 4 required) |
| 4 | Verified profile, optional email revoked | `revoke: [email]` | Verified, signed again without email |
| 5 | Verified profile, required phone revoked | `revoke: [phone]` | Pending, not signed, signed record emptied |
| 6 | **Verify 2, revoke 1:** email and phone ticked, address revoked | `verify: [email, phone], revoke: [address]` | Pending (address is required and now unticked), not signed. One save, one transaction |
| 7 | Retry of #3 with the same `Idempotency-Key` | the same body | The first response again; nothing is written twice |


### 3.2 The verify screen read

**`GET /v1/participants/:item_id/verification`** (aggregator-dpg, existing route), read by the popup when it opens. Only the profile's custodian (the owning coordinator) can read it; anyone else gets 404.

New fields, added beside the v1 ones:

```
"fields": {
  "name":    { "state": "verified",    "required": true },
  "dob":     { "state": "check_again", "required": true },
  "phone":   { "state": "not_checked", "required": true },
  "address": { "state": "not_added",   "required": true },
  "email":   { "state": "not_checked", "required": false }
},
"needs_review": true,
"required_verified": 1, "required_total": 4,
"signed_at": null
```

| `state` | Comes from | Popup shows |
|---|---|---|
| `verified` | entry with `valid = true` | Ticked |
| `check_again` | entry with `valid = false` | "Updated · check again" |
| `not_checked` | filled, no entry | "Not checked" ("New" on a Verified profile) |
| `not_added` | empty, no entry | "Not added". The tick is disabled; a required one keeps the profile Pending |

- `not_added` is kept apart from `not_checked` so the popup can disable the tick on an empty detail. Flagging can later use it to ask the participant to fill a missing detail.
- Details hidden by `x-show-if` are left out, as in v1.
- `required_verified` / `required_total` is the "3 of 4" count (required details only).
- **Who verified** stays at profile level: `verified_by`, `verified_by_name` and `verified_at` describe the current signing, as in v1, and are null while Pending. Only the owning coordinator verifies and reads this screen, so a per-detail name would only repeat their own. The per-detail `verified_by` and `verified_at` are stored (section 2.3), so they can be shown later without a storage change.

v1 fields stay, filled with their nearest v2 meaning, and are deprecated:
- `changed_fields`: required details in `check_again`.
- `fields_to_check_again`: optional details in `check_again`, and `not_checked` details on a Verified profile.
- `missing_required`: unchanged (required details in `not_added`).
- `review_version`: unchanged (already deprecated in favour of the ETag).

**ETag:** a fingerprint of what the popup shows: each shown detail's current value hash and its `state`, plus the profile's status. A participant edit to a verification detail, a tick or revoke from another tab, or a bulk verify job changes it, so the save answers 412 and the popup reloads. An edit to a detail that is not a verification detail does not change it.

**Errors:** unchanged (401, 403, 404, 500, 503), as problem details.

**Signals side:** the decrypt route with `verification: true` (used only by aggregator-dpg) gains, in its verification block:
- `fields`: each shown detail's state and `required`;
- `current`: `{field: {hash, required}}` for every filled detail, even when a required detail is missing, so aggregator-dpg can save ticks part-way and sign. v1's `to_sign`, empty whenever a required detail is missing, stays and is deprecated;
- `needs_review`.

### 3.3 The coordinator list

**`GET /v1/dashboard`** (aggregator-dpg), which calls Signals **`GET /api/v1/aggregator/dashboard`**. Both are existing routes and only gain fields and parameters.

**The list works only from what it already reads:** each profile's metrics row, plus the verification row of each profile on the page. It never opens or decrypts profiles. Anything that needs a profile's values (how many details are left to tick, which required detail is empty, whether a required detail is hidden for this profile) is shown only in the popup, which opens one profile.

**Tabs:**
- **Needs Review:** live profiles with no `pending` or `active` row, or with `needs_review`. A Verified profile with a new detail to check is here (as in v1).
- **Verified:** Verified profiles with `needs_review` false.
- The tab counts keep their shape (`verification: { needs_review, verified }`) with these rules.

**Each row's verification block gains:**
- `required_verified`: required details with `valid = true`, from the stored ticks;
- `has_check_again`: a stored tick with `valid = false`;
- `verified_fields`: the names of the stored ticks with `valid = true`, from the same verification row (added during the build, approved 24 Dec 2026). It tells "Not checked yet" from "To check";
- `needs_review`.

The v1 fields stay, filled with their nearest meaning, and are deprecated. `can_verify` becomes "live, and has something to tick". New `can_revoke`: live or draft, and the profile has a tick to remove.

**"3 of 4 verified"** (required details only) is shown only on Pending profiles; a Verified profile shows "Verified". The UI builds it: the "3" is `required_verified`, the "4" is the number of required details in the domain's verification config, which the portal already loads. A required detail hidden by `x-show-if` on one profile still counts in the "4"; showing the count only while Pending keeps a complete profile from ever reading "3 of 4".

**Required count:** `GET /v1/aggregator-config` gives each domain `verification.required_fields` (added during the build, approved 24 Dec 2026), the "4" in "3 of 4".

**Row notes** (UI labels, worked out from the row; no counts are stored):

| Note | When |
|---|---|
| Not checked yet | No verification row |
| Updated · check again | `has_check_again` |
| New detail to check | Verified and `needs_review` |
| To check | Pending and `needs_review` |
| Required detail missing | Pending, a row exists, and not `needs_review`: everything filled is ticked, so a required detail is empty |
| Draft · bulk upload only | Profile status is draft |

"3 to check" from the scope becomes "To check": the number needs each profile's values, which the list does not read.

**New filters** (new query parameters on both routes; adding one is not a breaking change):
- `joined_on_from`, `joined_on_to`: dates (`YYYY-MM-DD`), both inclusive, in India time (IST). They filter on `item_metrics.profile_created_at`, which already holds the profile's creation time and is already in each row and in the export.
- `status` (activity) and `lifecycle` (profile status) already exist; the UI shows them if it does not yet.

**Paging** stays `page` / `limit`. The standard's cursor paging is for new routes; changing this one would be a breaking change.

### 3.4 Export

Both coordinator exports gain three columns. A CSV column is not part of the API schema, so this is not a breaking change.

| Column | Value | Comes from |
|---|---|---|
| `verification_status` | `pending` or `verified` | `items.verification_status` |
| `verified_fields` | Ticked details, `;`-separated (for example `dob;name;phone`) | `items.verified_fields` |
| `verified_at` | When the current record was signed, empty while Pending. ISO 8601 UTC, like the export's other dates | `item_verification.issued_at` |

- **Export selected CSV** (`GET /v1/dashboard/export` → Signals `GET /api/v1/aggregator/export`): one join to `items` and to the verification row per exported profile.
- **Export profile data** (`POST /v1/dashboard/export/profiles` → Signals decrypt): every decrypt row also carries `verification_status`, `verified_fields` and `signed_at`, so the columns come with the profile read it already does. No extra decrypting and no extra call.
- `required_verified` ("3 of 4") is not exported: the "4" comes from the config in the UI. `verified_fields` shows what is ticked.
- The exports' filters do not change. Today "Export selected CSV" ignores the list's tab and filters; that is outside verification and stays as it is.

### 3.5 Ticks on list cards, the shared profile page and the map popup

Each verified detail shows a tick on public cards too, not only the Verified tag (scope item 12).


```mermaid
sequenceDiagram
    actor V as Visitor
    participant UI as Signals UI
    participant S as Signals
    participant Q as signals-search
    V->>UI: browse the list, open a map pin or a shared profile
    alt list view
        UI->>S: POST /network/item/discover
        S->>Q: search
        Q-->>S: results with verification_status, verified_fields
        Note over S: signals-search down: native read of items, same fields
    else map popup or shared profile page
        UI->>S: GET /network/item/fetch
        S->>S: items row with verification_status, verified_fields
    end
    S-->>UI: items with verified_fields
    UI-->>V: Verified tag, and a tick on each shown detail named in verified_fields
```

The ticks come from `items.verified_fields` (section 2.4). A stored column reaches a screen only if the route reading the profile selects and returns it, so every route that already returns `verification_status` also returns `verified_fields`:

| Where | Serves | Change |
|---|---|---|
| signals-search | List view cards | Select `i.verified_fields` in the query that already selects `i.verification_status`, and return it on each result. Raise the result cache prefix from `search:v2:` to `search:v3:`, so cached results without the field are never served (as v1 did) |
| Signals discover | List view cards, and its fallback when signals-search is down | Pass `verified_fields` through from signals-search and from the fallback read |
| Signals `item_fetch_runtime` | Shared profile page, map popup card, reads from other instances | Add `items.verified_fields` to the columns it already selects |
| Markers | Map pins and clusters | No change: they show only the Verified tick |

- Every change only adds a field, so none is breaking.
- An older instance or signals-search does not send the field. The UI treats a missing `verified_fields` as empty: no ticks, and the Verified tag still comes from `verification_status`.
- `verified_fields` holds detail names, never values. The UI ticks only the details a card shows, so a private detail that is not displayed gets no tick.
- No extra join or query: one more column from an `items` row already being read.

### 3.6 The participant's own view

The owner read (`…/item/fetch`) keeps its shape, `verification: {status, verified_fields}`. `verified_fields` now comes from `items.verified_fields` instead of being worked out from the v1 rows. The status banner and the ticks on the participant's profile and edit page use it as today.

### 3.7 Every route change

**New routes** (aggregator-dpg, section 4.4):

| # | Route | Purpose |
|---|---|---|
| N1 | `POST /v1/participants/verification/search` | Bulk verify preview, up to 100 profiles per call |
| N2 | `POST /v1/verification-jobs` | Start a bulk verify job (`202`, `Idempotency-Key`, limit per domain) |
| N3 | `GET /v1/jobs/{job_id}` | Job status, progress and counts |
| N4 | `GET /v1/jobs/{job_id}/items` | Each profile's outcome, 100 per page |

**Changed routes** (fields and parameters are only added, so none is a breaking change):

| # | Service | Route | Change |
|---|---|---|---|
| C1 | aggregator-dpg | `POST /v1/participants/:item_id/verify` | `verify` / `revoke` lists, `Idempotency-Key`; response gains `pending` status, `signed`, `signed_at`, `verified_fields` (section 3.1) |
| C2 | aggregator-dpg | `GET /v1/participants/:item_id/verification` | `fields` (state per detail), `needs_review`, `required_verified` / `required_total`, `signed_at`; the ETag covers what is shown (section 3.2) |
| C3 | aggregator-dpg | `GET /v1/dashboard` | `joined_on_from`, `joined_on_to`; row fields `required_verified`, `has_check_again`, `needs_review`; new tab rules (section 3.3) |
| C4 | aggregator-dpg | `GET /v1/dashboard/export`, `POST /v1/dashboard/export/profiles` | CSV columns `verification_status`, `verified_fields`, `verified_at` (section 3.4) |
| C5 | Signals | `POST /api/v1/aggregator/item/verification/attach` | `verify` / `revoke`, optional `signed_record`; response gains `signed`, `verified_fields`, `version`; errors as problem details (section 3.1) |
| C6 | Signals | `POST /api/v1/admin/participant/decrypt` (`verification: true`) | Verification block gains `fields`, `current`, `needs_review` (section 3.2) |
| C7 | Signals | `GET /api/v1/aggregator/dashboard` | As C3 |
| C8 | Signals | `GET /api/v1/aggregator/dashboard/export` | As C4 |
| C9 | Signals | `POST /api/v1/network/item/discover` | Results gain `verified_fields`, from signals-search and the fallback (section 3.5) |
| C10 | Signals | `POST /api/v1/network/item/fetch` | Gains `verified_fields` (section 3.5) |
| C11 | Signals | `GET /api/v1/item/fetch` (owner) | `verification` gains `pending_recheck`; `verified_fields` read from `items` (sections 3.6, 5.1) |
| C12 | signals-search | `POST /v1/search`, `POST /v1/search/flat` | Results gain `verified_fields`; cache prefix `search:v3:` (section 3.5) |

**Behaviour changes with no route change:** the participant's profile save (the edit check and `needs_review`), the bulk upload worker (section 4.1), retire and delete (section 2.8). `…/item/markers` does not change.

## 4. Bulk upload and bulk verify

### 4.1 Bulk upload with verification

Unchanged from v1 except for what a row gets: when the uploader confirms verification, the worker ticks every filled detail of the row and signs only when every required detail is filled (the golden rule). A row missing a required detail keeps its ticks and stays Pending; v1 left it with nothing. It uses the same save as the popup (section 3.1), with explicit lists the worker builds.

The upload's counters keep their names: `not_verified_missing_fields` now counts rows that were ticked but stay Pending.

### 4.2 Bulk verify: the flow

1. In the list, the coordinator selects profiles and presses Verify. Only profiles with something to verify can be selected: live, theirs, and with a detail to tick (no verification row, or `needs_review`).
2. **Preview** (route 1): the screen reads the selection, at most 100 per call, so a larger selection is read in several calls. Each row shows the profile's details, what will be ticked, and the outcome: **Becomes Verified** or **Stays Pending** (a required detail is empty). The coordinator can untick rows.
3. **Start** (route 2): the screen sends the rows left ticked. A job is created and its id comes back at once (`202`).
4. **Worker**, one profile at a time:
   - re-reads the profile and compares it with the fingerprint the preview showed. If it changed, the profile is skipped ("changed since you checked"), so nothing the coordinator did not see is ticked;
   - ticks every filled detail not yet verified, both `not_checked` and `check_again`. With no flagging in phase 1, `check_again` only means a ticked detail the participant later edited; its new value is in the preview;
   - saves through the same path as the popup, and signs only if the profile is Verified after the save;
   - retries a failure; one failure never stops the rest.
5. **Progress and result** (routes 3 and 4): the dialog shows progress, then the summary (Verified, Stayed Pending, Skipped, Failed) and each profile's outcome.
   - Closing the dialog does not stop the job, which runs in the worker. While the page stays open, a bar on the list shows "Bulk verify running · 12 of 42", then "Bulk verify done · … · View details", which reopens the summary.
   - The page keeps the job id in memory only. After a reload the bar is gone, and the list's tabs show the outcome (Verified profiles are in the Verified tab).
   - Only one bulk verify job per coordinator runs at a time.

**A profile that changed after the list loaded** (for example, verified from another tab) comes back from the preview marked as already verified or not verifiable, and is left out of the job. This is a rare safety case, not a group on the screen.

### 4.3 The limit

- `bulk_verify_max_profiles` per domain in `config.json`, next to the verification fields. **Set to 50 for every domain** to start with.
- When the config leaves it out, the default is **500**.
- The screen stops the selection at the domain's limit ("You can verify up to 50 profiles at a time"). The start route refuses more, as a safety net.

### 4.4 New routes (aggregator-dpg)

**Route 1: preview.** `POST /v1/participants/verification/search` (a read with a body is a `…/search` in the standard).

```
{ "item_ids": ["...", "..."] }      // 1–100 per call
```

`200`:

```
{ "data": [ { "item_id": "...", "name": "...",
              "fields": { "name": { "state": "not_checked", "required": true, "value": "..." } },
              "will_verify": ["name", "phone"],
              "outcome": "becomes_verified" | "stays_pending" | "nothing_to_verify" | "cannot_verify",
              "etag": "<fingerprint of what is shown>" } ] }
```

- A profile the coordinator does not own comes back as `cannot_verify` with no details.
- Errors: 400 (empty, more than 100, duplicate ids), 401, 403 (no `profiles.verify`), 503.
- Caller: the bulk verify screen.

**Route 2: start the job.** `POST /v1/verification-jobs`, with an `Idempotency-Key` header.

```
{ "domain": "seeker", "items": [ { "item_id": "...", "etag": "..." } ] }   // 1 to the domain's limit
```

`202` with `Location: /v1/jobs/{job_id}`:

```
{ "job_id": "...", "status": "queued", "total": 42 }
```

- Errors: 400 (empty, over the domain's limit, duplicates), 401, 403, 409 `job_already_running`, 422 (the same `Idempotency-Key` with another body), 503.
- Caller: the Verify button on the bulk verify screen.

**Route 3: read the job.** `GET /v1/jobs/{job_id}` (the path the standard names for jobs).

```
{ "job_id": "...", "kind": "bulk_verification",
  "status": "queued" | "processing" | "completed" | "partial" | "failed",
  "total": 42, "done": 12,
  "counts": { "verified": 8, "stayed_pending": 3, "skipped": 1, "failed": 0 },
  "created_at": "...", "completed_at": null }
```

- Errors: 401, 404 (not the caller's job, or no such job).
- Caller: the dialog and the list's bar, polling every few seconds while the job runs.

**Route 4: the job's results.** `GET /v1/jobs/{job_id}/items?limit=100&cursor=...`

```
{ "data": [ { "item_id": "...", "name": "...",
              "outcome": "verified" | "stayed_pending" | "skipped" | "failed",
              "reason": "changed_since_checked" | "already_verified" | "not_verifiable" | "verification_unavailable" | null } ],
  "next_cursor": "..." }
```

- Errors: 401, 404.
- Caller: the summary in the dialog.

### 4.5 Open question: where bulk verify runs, and where its jobs are kept

Bulk verify runs in the aggregator-dpg worker, so each job and each profile's outcome must be stored somewhere the API and the worker both read. (Bulk upload is not affected: it already keeps its jobs in `bulk_uploads` and its rows in the worker queue.) The choices:

1. **Reuse the campaign job tables** (`campaign_job`, `campaign_job_item`), with a new `verification` channel and new item statuses (`verified`, `stayed_pending`). The worker loop, retries, progress and stall watchdog already exist. But the tables are named and built for campaigns: provider columns, and routes locked to the campaign manager service.
2. **New tables** `verification_job` and `verification_job_item`, copying the same pattern. Clean names and only the columns bulk verify needs, but a second copy of the same machinery, and two new tables through the table sign-off.
3. **Run bulk verify in the API request, not the worker,** so nothing is stored. Simplest, but:
   - each profile is signed by the credential service, so a large selection takes longer than the API standard's 30-second limit, which requires a job for such work;
   - closing the dialog or reloading the page during the request loses the progress and the result;
   - a deploy or restart in the middle stops it part-way, with no record of how far it got.

   It could only work with a much smaller limit (around 10 profiles), with no progress bar.

## 5. Participant side

The edit check is in section 2.12. This part is what the participant sees. The wording below has been reviewed by product. Every new or changed text also gets its Hindi version.


```mermaid
sequenceDiagram
    actor U as Participant
    participant UI as Signals UI
    participant S as Signals
    U->>UI: open the edit page
    UI->>S: GET /items/{item_id} (include=verification, reveal=private_state)
    S-->>UI: values, verified_fields, pending_recheck, missing_required
    UI-->>U: one banner, ticks, "Go to field" for an empty required detail
    U->>UI: edit a verified detail and save
    UI->>S: PATCH /items/{item_id}
    S->>S: edit check: hash differs, entry valid = false, needs_review = true
    S->>S: if the detail is required: Pending, signed record emptied
    S-->>UI: saved
    UI-->>U: banner "Sent for verification", detail shows "Updated. Waiting for your coordinator…"
    Note over S: The profile shows in the coordinator's Needs Review tab with "Updated · check again"
```

**Dropped with flagging:** the "details need your update" banner, "Needs your update", "Verification withdrawn", the remark box ("From your coordinator"), the counts in the left menu and the footer, and every revoke message. After a revoke the participant only sees the tick go.

### 5.1 Data

The owner read (`…/item/fetch`, section 3.6) gains one field: `verification.pending_recheck`, the details that were ticked and then edited by the participant (entries with `valid = false`). It is read from the profile's own verification row (one row, one profile) and adding it is not a breaking change. Everything else the page needs (its own values and the required list) it already has.

### 5.2 Banner at the top of the edit page

One banner at a time, in this order:

| When | Heading | Text |
|---|---|---|
| Pending, and a detail marked "Required for verification" is empty | Waiting for verification | Your coordinator checks the details marked "Required for verification". Fill them all in so your profile can be verified. Below it, the empty details' names, each with "Go to field", which scrolls to the detail and puts the cursor in it |
| The participant edited a ticked detail (`pending_recheck` is not empty) | Sent for verification | You updated Mobile Number. Your coordinator will check it again. Your profile shows "Pending verification" until then. (The last sentence only when the detail is required) |
| Pending, every required detail filled, nothing sent back | Waiting for verification | Your coordinator checks the details marked "Required for verification". Details already checked show a tick. |
| Verified, nothing sent back | No banner; the Verified status shows at the top, as in v1 | |

### 5.3 On each detail

| State | Shows |
|---|---|
| A detail the coordinator checks | Tag **Required for verification** (as v1) |
| Ticked | **Verified** |
| Ticked, then edited by the participant (`pending_recheck`) | **Updated. Waiting for your coordinator to check it again.** |
| Not checked yet | Nothing extra |

### 5.4 Other text

- Editing a verified detail:
  - required: **This detail is verified. If you change it, your profile will show "Pending verification" until your coordinator checks it again.** (replaces v1's "loses its Verified badge");
  - optional: **This detail is verified. If you change it, it loses its tick until your coordinator checks it again.** (as v1).
- Status at the top of the edit page: **Pending verification** or **Verified** (as v1).
- Public profile card, the Verified tag's hint: **Checked by the person's coordinator. Verified.**
- Every new or changed text gets its Hindi version in the translation file.

## 6. Migrations and scripts

- **The v1 data migration** (section 2.8) is a Signals migration, not a one-off script: the table rules put a backfill that applies to every instance in the migration. Release 1 expands and fills; release 2 contracts. Both go through the table sign-off.
- **`items.verified_fields`** is added and filled by a custom migration in release 1 (section 2.4).
- **The new-field script** (adhoc-scripts, for a field added to a domain's verification list): changed to set `needs_review = true` on Verified profiles that have the new field filled, instead of adding it to `fields_to_check_again`. It stays a one-off script, because it runs only on the instance whose config changed.

## 7. Open questions

1. **Keep earlier signed records?** (section 2.7) Asked to product. If yes, they are kept on the row (at most 2 before the current one), because the table standard allows no history tables.
2. **Where bulk verify jobs are kept** (section 4.5): reuse the campaign job tables, add new tables, or run bulk verify in the request with a much smaller limit.

## 8. Delivery

**What each repo changes:**

| Repo | Changes |
|---|---|
| signals-dpg | Storage and the two-release migration (section 2); the save and edit check; attach, decrypt, dashboard, export, discover, network fetch and owner fetch (section 3); participant edit page and public ticks (section 5) |
| aggregator-dpg | Verify save and screen read, list, export (section 3); bulk verify routes and worker job, bulk upload rule (section 4); popup, list and bulk verify screens (sections 3.1–3.3 and 4.2) |
| signals-search | `verified_fields` in results, cache prefix `search:v3:` (section 3.5) |
| bluedots-schemas | `bulk_verify_max_profiles` per domain in `config.json` (50 to start). Separately, each domain's and instance's verification field list is still being completed (some fields in bluedots-schemas#66, not merged; the list for the production instances is awaited) |
| adhoc-scripts | The new-field script sets `needs_review` (section 6) |
| bluedots-e2e | A v2 journey: verify part-way, finish, remove a tick, bulk verify, participant edit back to "Updated · check again" |

**Order and releases:**
- Release 1 ships the expand migration, the new code in every repo, and v1's columns kept in step, so a rollback still works. Release 2, once release 1 is settled, drops v1's columns and rows (section 2.8).
- The table changes go through the table sign-off (ER diagram, data-model note, approval). Every route change passes the API standard checks (lint and breaking-change diff).
- This design goes into the top signals-dpg pull request with the code.

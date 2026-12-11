# Profile verification v1: design

**Story:** signals-dpg#883 · **Build:** signals-dpg#974 · **Design task:** signals-dpg#1007 · **Tasks:** signals-dpg#929 (Signals), aggregator-dpg#1178 (aggregator-dpg), signals-search#237, bluedots-schemas#63, bluedots-automation#366 and #369, adhoc-scripts#33 and #34
**Status:** reviewed, 8 Dec 2026 (review decisions: signals-dpg#974)
**Replaces:** the 12 Nov design (field-by-field checking, a token signed by Signals, verification always a go-live condition).
**Related:** "Verification and Verifiable Credentials for Blue Dots – Profiles" (high-level design, v0.4). Section 14 lists where this design differs from it, and why.
**Not in this document:** how v1 uses Sunbird RC (which APIs, who calls them, local test results) is in the Sunbird RC design. Running Sunbird RC in production (network access, Vault, backups, the public host for `did.json`) is decided later, before deployment.

---

## 1. What v1 does

A coordinator in the aggregator portal checks a participant's key details and clicks **Verify**. aggregator-dpg has the check signed in the coordinator's **organisation's** name by Sunbird RC, and stores the signed record in Signals. Signals checks the record and marks the profile **Verified**.

- Two statuses only: **Pending** and **Verified**.
- The whole profile is verified in one go. There is no field-by-field checking in v1.
- A bulk upload can verify the uploaded profiles when the uploader ticks a confirmation checkbox.
- If the participant later edits a **required** verified field, the record stops counting and the profile goes back to Pending.
- The participant (on their own profile in Signals) and the coordinator (in the aggregator portal) see the verification; others see a Verified tag on profile cards in the Signals list and map, and search can filter to Verified profiles.
- Going live never depends on verification.

## 2. Scope

**In v1**

| Item | Detail |
|---|---|
| Verify a whole profile | One Verify action per profile. All required verification fields must be filled |
| Who verifies | Only the participant's own coordinator (the one who onboarded them). Self-signups: the coordinator who is the default aggregator |
| Bulk upload | A confirmation checkbox; per deployment mandatory or optional (default mandatory) |
| Going live | Never depends on verification |
| Participant side | Verified/Pending status, a tick on each verified field, a "Required for verification" label on verification fields, a warning before editing a verified field (Signals profile form only) |
| Others (Signals list, map and search) | A Verified tag on profile cards: the list grid, the profile modal, the match-score card and the card that opens from a map pin (desktop and mobile). Search can filter to Verified profiles (signals-search and the Signals fetch), and results carry the status. Not on map pins or clusters, or the public share page. A "Verified only" chip in a new "Verification" group of the list view's Filters panel (desktop popover, mobile drawer), using the panel's existing chip style because Signals has no switch component, plus the usual applied-filter chip; hidden in the map view, because the marker call doesn't take the filter. It sends `verified: true` to API 9. Why: Decided in review: search already joins the profile table, so the stored status (section 9) gives an indexed filter with no change to how data reaches search, and aggregator lists, search and voice-bot queries need "only Verified" |
| Coordinator side | Verification inside the existing My Blue Dots table: tabs All / Needs Review / Verified, the verify screen, "Verified by" and date |
| Permission | `profiles.verify` added to aggregator-dpg's Coordinator role (one line in the built-in roles, one seed migration, the RBAC doc's table). Why: `profiles.verify` already exists in aggregator-dpg's permission catalogue but is held only by Network Admin and Org Onboarder and checked by no route; without it on the Coordinator role, no coordinator could verify. RBAC checks a permission against a target organisation, so the same permission serves organisation-wide verify by admins later |
| Signing | Each organisation has its own key and DID in Sunbird RC. Every verification is a record signed with the organisation's key. Sunbird RC sits behind the Credential-Service interface (12.1) |

**Not in v1**

| Item | Why |
|---|---|
| Field-by-field checking, partial status | Needs a third status and stored progress. Planned for v2. The record already lists each field, so v2 builds on it |
| Revoke | Needs a reason, a message to the participant, and rules on who may revoke and when |
| Flags, notes, reminders, SMS | Need notifications and a send-back-for-correction flow |
| Bulk verify (many profiles in one click) | A Verified tag should mean someone looked at that profile. Bulk upload already covers verifying many at once, with an explicit checkbox |
| The tag on map pins and clusters, and the public share page | Pins and clusters come from the lightweight marker call (up to 25,000 markers), which carries only locations; the tag shows on the card once a pin is opened. The share page was left out in the review; it already fetches the profile through API 8, so it receives the status, and showing it later is a UI-only change |
| A verification status column in the My Blue Dots downloads | The list download reads only the timed metrics table, so it would need a join to the profile's status. Kept out for scope; the Needs Review / Verified tabs show the status |
| Filters, data completeness column | Not needed for the core job; each coordinator's list is small |
| Organisation owner or parent organisation verifying | They can't see other coordinators' participants today; that depends on the new relationship model |
| The Network Admin applying field-list changes to Verified profiles (sending them to Pending) | Needs a background job that finds and moves every affected profile. Field-list changes are rare, so in v1 a manual script, run once when a field is added, marks it as a new detail to check on Verified profiles that have a value in it (8.2) |
| Warning before editing on the voice bot | A spoken warning needs its own conversation design |
| Verifiable credentials (VC) and wallets | Level 2, in v2. The Credential-Service interface already declares the VC operations (12.1) |

**Known limits in v1:**
- A schema change that alters which answer shows a field (`x-show-if`) takes effect on a profile's stored "new detail to check" list only when the profile is next saved. Until then the aggregator dashboard can still list it under Needs Review, while the verify screen shows nothing new; verifying it again is harmless. Why: the stored list is rewritten only by the edit check on save, and nothing re-runs it on a schema deploy.
- The aggregator portal names verification fields by the titles of the domain's first profile type. Every domain has one profile type today; a domain with a second type would show the first type's titles. Why: the portal reads the titles from the aggregator config, which carries one item schema per domain.

## 3. Configuration

Everything is set per domain in a new `config.json`, kept beside `network.json` (like `consent.json`). `network.json` keeps what the network is (domains, schemas, actions); `config.json` holds feature settings, grouped by domain so all of a domain's settings sit together. v1 adds only the `verification` block; moving existing settings out of `network.json` is a separate task.

```json
{
  "domains": {
    "seeker": {
      "verification": {
        "enabled": true,
        "level": "verification",
        "bulk_upload_confirmation": "mandatory",
        "fields": {
          "required": ["name", "phone", "location", "highest_qualification"],
          "optional": ["email", "alternate_phone", "skills", "languages"]
        }
      }
    },
    "provider": {
      "verification": { "enabled": false }
    }
  }
}
```

| Setting | Values | Default |
|---|---|---|
| `domains.<domain id>` | A domain of `network.json` | A domain not listed has verification off |
| `verification.enabled` | `true` / `false` | `false` |
| `verification.level` | `"verification"` (v1) / `"vc"` (v2) | `"verification"` |
| `verification.bulk_upload_confirmation` | `"mandatory"` / `"optional"` | `"mandatory"` |
| `verification.fields.required` | Field names that must be filled to verify | at least one when enabled |
| `verification.fields.optional` | Field names signed too when filled; they never block Verify | `[]` |

- **Field names** are property names in the domain's profile schema; a whole field is signed (`location` covers all its parts). The profile schemas don't change.
- **A missing `config.json`** means verification is off everywhere. The `domains` wrapper leaves room for network-wide settings later.
- **Going live never depends on verification.** There is no verification condition in `go_live_required`, so a live profile whose required field is edited stays live and shows Pending, and profiles already live at switch-on stay live.

**Who reads it**
- **Signals:** the whole file (field lists, edit checks, tabs, attach), read the same way as `network.json`: from the file mounted beside it, or with a remote network config (`NETWORK_CONFIG_SOURCE=remote`) fetched from the same folder as the network's URL. A missing file (404) means verification is off; any other read or fetch failure stops Signals starting. The Signals UI gets it through API 7 when it asks for it.
- **aggregator-dpg:** `enabled`, `level` and `bulk_upload_confirmation` (the Verify action and the upload checkbox), loaded next to `network.json` by its existing network-config package. The field lists come from Signals (API 1), so aggregator-dpg never needs them.
- Everything in `config.json` is visible to the browser, like `network.json`, so secrets never go in it.

**Signals refuses to start when:**
- `config.json` has an unknown key at any level (a misspelt key is never silently ignored);
- a domain isn't in `network.json`, or a field isn't in that domain's profile schema;
- a field is in both `required` and `optional`;
- `enabled` is `true` with no required field;
- a value isn't allowed, or `level` is `"vc"` (no VC adapter in v1);
- `enabled` is `false` with any other key beside it;
- `enabled` is `true` and the hash key or the DID host is missing (section 7.4).

To turn verification off, a domain's block is exactly `"verification": { "enabled": false }`. Flipping `enabled` to `false` and leaving the other settings in place stops Signals on purpose: a wrong `config.json` fails the deployment instead of running with settings nobody meant.

aggregator-dpg reads only `enabled`, `level` and `bulk_upload_confirmation` and does not repeat these checks. Signals is the check, so a wrong file is caught when Signals starts.

## 4. Statuses and who can verify what

| Status | Meaning |
|---|---|
| **Pending** | No active signed record |
| **Verified** | An active signed record exists |

(Profiles in a domain with verification off show `not_applicable`.)

**When the coordinator can verify a profile**

| Profile | Coordinator can verify |
|---|---|
| Live, Pending | Yes |
| Live, Verified, with a new detail to check | Yes (re-check) |
| Live, Verified, nothing new | No |
| Draft | No; only through bulk upload |
| Paused, retired | No |

**Other rules**
- **Bulk-uploaded drafts:** a row is signed at upload when the checkbox is ticked and every required verification field is in the row. The profile is Verified straight away, even as a draft. Others can't see drafts, and the participant takes the profile live by logging in. Rows missing a required field get no record.
- **Profiles already live at switch-on:** stay live and Pending, and appear in the coordinator's list.
- **Moves** (when moving participants is built): a profile stays Verified after a move, until a required verified field is edited.
- **Retire:** the active record becomes invalid with the reason "retired" (section 8.6).
- **Coordinator edits:** coordinators can't edit participant profiles today. When that is built, decide whether their edits send a profile back to Pending.

**Hidden fields.** A schema can hide a follow-up field depending on another answer (for example the ITI trade is shown only when the highest qualification is ITI). Signals applies the schema's conditional rules (`x-show-if`) on the server, with the same evaluator the Signals form uses, shared rather than copied. Today only the UI evaluates them. A hidden field is skipped everywhere: it is never required (`missing_required`), never signed (`to_sign`), even when an old value from an earlier answer is still stored, and never flagged by the edit check or as a new detail to check. Why: otherwise a profile whose hidden required field is empty could never be verified, and a stale hidden value would get a Verified tick.

**Who verifies**
- Only the participant's own coordinator: the acting organisation in the request must be the participant's onboarding organisation (`onboarded_by_org_id`). In Signals every coordinator is its own organisation.
- Self-signups are tagged to the default aggregator, which in Signals is one coordinator-level organisation, so that coordinator verifies them.

## 5. The signed record

aggregator-dpg builds the record, Sunbird RC signs it with the organisation's key, and Signals stores it.

```json
{
  "@context": [{ "@vocab": "https://bluedotseconomy.org/ns/verification#" }],
  "id": "urn:uuid:3b9e1a7c-…",
  "type": "BlueDotsVerification",
  "issuer": { "id": "did:web:<sunbird host>:org-17", "name": "Example Organisation" },
  "organisationId": "org-17",
  "profileRef": "item-555",
  "profileType": "seeker",
  "attributes": {
    "email":                 { "hash": "51ac…", "required": false },
    "highest_qualification": { "hash": "3d77…", "required": true },
    "languages":             { "hash": "8e10…", "required": false },
    "location":              { "hash": "e9b4…", "required": true },
    "name":                  { "hash": "a1f3…", "required": true },
    "phone":                 { "hash": "7c20…", "required": true },
    "skills":                { "hash": "b5d2…", "required": false }
  },
  "issuedAt": "2026-12-04T10:00:00Z",
  "proof": {
    "type": "Ed25519Signature2020",
    "created": "2026-12-04T10:00:00Z",
    "verificationMethod": "did:web:<sunbird host>:org-17#key-0",
    "proofPurpose": "assertionMethod",
    "proofValue": "z5Kd…"
  }
}
```

| Field | Meaning |
|---|---|
| `@context` | Required by Sunbird RC's signing (linked-data signatures). An inline vocabulary is used because signing failed in testing with only the W3C credentials context. When signing, Sunbird RC appends `https://w3id.org/security/suites/ed25519-2020/v1`, so the stored record has both entries |
| `id` | The record's id, set by aggregator-dpg before signing. Makes attach safe to retry |
| `issuer` | The organisation's DID and name |
| `organisationId` | The aggregator-dpg organisation id. Must equal the last part of the issuer DID (section 10) |
| `profileRef`, `profileType` | The Signals profile id and its domain |
| `attributes` | One entry per field checked: every required field plus every optional field that had a value (empty optional fields are not included). Each holds the field's keyed hash (section 7) and whether it was required at the time of verification |
| `proof` | Sunbird RC's signature |

**Not in the record:** any value or personal data, and the coordinator's id (kept in a Signals column, `verified_by`).

### 5.1 Why the record is shaped this way

These choices are recorded with their reasons so they can be revisited later without re-deriving them.

**`profileRef` is the Signals item id, not a URL.**
- Only Signals reads it at the Verification level: attach checks that it equals the profile being attached (API 2, check 4). No outside party follows it.
- A signed record can never change. A URL carries the instance's host and the profile page's path; if either changes later, every old record would point to a dead address, and fixing that means re-signing every profile.
- The item id stays the same for the profile's whole life.
- It causes no problem for VCs in v2. A VC is a separate, new document made by a different operation (`issue`, not `signRecord`), with its own fields; it can carry the profile's URL, as in the high-level design's VC sample, because a VC is shown to outside parties. Verification records and VCs are separate rows told apart by `level`, so v1 records are never converted.

**The clean-up rules version and the hash key version are not in the record.** They are Signals columns (`normalisation_version`, `hash_key_version`, section 9), set by Signals at attach.
- They describe how Signals made the hashes, not what the organisation vouched for, and only Signals uses them.
- Signals sets them itself, so a wrong value from aggregator-dpg can't end up in a signed record that can never be corrected.

**Why a clean-up rules version is needed.** Clean-up rules may have to change later. For example, `09845012345` and `9845012345` should count as the same phone number, so a rule to drop a leading 0 is added; or Hindi and Kannada names can be stored as different character sequences that look identical, so a Unicode rule is added. After such a change, cleaning a stored value again can give different text and so a different hash, though nobody edited anything, and every affected Verified profile would look edited and go to Pending. With the version on each row, older records are checked with the rules they were made with, and the new rules apply only to new verifications. Without it, the rules could never change.

**Why a hash key version is needed.** The key comes from a deployment secret. If it leaks, it has to be changed, and hashes made with the old key no longer match. The version on each row says which key to check with. v1 runs with one key; keeping the previous key beside a new one is added only if a key ever has to change, as with Signals' PII key, whose stored values carry a version for a future rotation.

**The organisation's id is in the record; the coordinator's id is not.**
- The organisation is the party that vouches and signs. `organisationId` lets Signals check the signing DID belongs to that organisation without a stored mapping (section 10).
- A coordinator is a person: their id would be personal data in a record that can never be changed or removed, and coordinators join and leave organisations. Who clicked Verify is kept in the Signals column `verified_by`.

**One hash per field, as a map** (section 7.3): needed for the required/optional edit rule, "details changed: <field>" and per-field ticks.

**Inline `@vocab`:** Sunbird RC signing failed in testing with only the W3C credentials context.

## 6. Flow overview

```
Coordinator clicks Verify (aggregator portal)
   │
   ▼
aggregator-dpg ──(1)──> Signals     API 1: hashes of the current values (to_sign)
aggregator-dpg ──(2)──> Sunbird RC  POST /utils/sign with the organisation's DID
aggregator-dpg ──(3)──> Signals     API 2: attach the signed record → checks → Verified
```

- aggregator-dpg talks to Sunbird RC. Signals never calls Sunbird RC; it only reads the organisation's public `did.json` to check signatures.
- The participant's values and the hash key never leave Signals. aggregator-dpg and Sunbird RC see only field names and keyed hashes.

## 7. Hashing

### 7.1 Why the values are normalised before hashing

A hash changes when even one character changes. The same details reach Signals through several paths (the web form, the voice bot, CSV uploads), each formatting them slightly differently, with nobody changing anything:

| What happens | Before | After | Real change? |
|---|---|---|---|
| The form re-saves the name | `"Ganga Devi"` | `"Ganga Devi "` | No |
| The voice bot re-collects the name | `"Ganga Devi"` | `"ganga devi"` | No |
| A CSV re-upload has another phone format | `"+919845012345"` | `"98450 12345"` | No |
| A multi-select is re-saved in another order | `["Welding", "Electrician"]` | `["Electrician", "Welding"]` | No |
| The participant changes their number | `"+919845012345"` | `"+919900011111"` | **Yes** |

Without normalising, the first four would each invalidate the record and send the profile back to the coordinator for no reason. Normalising also lets Signals recompute the same hash later from the stored values.

**Rules (version 1)**

| Type | Rule | Example |
|---|---|---|
| Text (including names) | Trim, collapse spaces, lowercase | `"  Ganga   Devi "` → `ganga devi` |
| Phone | Digits only, with country code | `"+91 98450-12345"` → `919845012345` |
| Email | Trim, lowercase | `" Ganga.D@Gmail.com"` → `ganga.d@gmail.com` |
| Dropdown | The stored value, unchanged | `"ITI"` → `ITI` |
| Multi-select | Sorted | `["Welding", "Electrician"]` → `["Electrician", "Welding"]` |
| Location | The stored value, with keys in a fixed order | `{lat, lng, label}` → same, keys sorted |

- Normalise formatting only, never meaning.
- Each row stores the rules version it was hashed with (`normalisation_version`). If a rule changes later (for example a new phone format or Unicode handling for Hindi and Kannada names), edit checks on older records still use the old rules, so changing a rule never sends Verified profiles to Pending; a new version applies only to new verifications. The version is not in the signed record.

### 7.2 Keyed hash

Each normalised value is hashed with HMAC-SHA256 and a secret key that only Signals holds. A plain hash of a phone number could be reversed by trying every 10-digit number; a keyed hash can't without the key.

### 7.3 One hash, or one hash per field (decided: per field, as a map)

**Way 1: one combined hash over all checked fields.** It tells Signals that *something* changed, not *which* field. That can't support three v1 rules: a required-field edit makes the profile Pending but an optional-field edit doesn't; the coordinator sees "details changed: phone"; the participant gets a tick per field. Making it work needs one of:
- **1a.** A second table holding each field's hash (`item_verification_field`: record id, field, hash, required, changed at). The combined hash in the record is computed from these, in field-name order. Two copies of the same facts must always agree.
- **1b.** Comparing old and new values on every save. It compares against the previous value instead of what was verified, and a write that skips the check (a script, a migration, a missed path) goes unnoticed for good.

**Way 2 (decided): a keyed hash per field inside the signed record, as a map of fields.** One signed record, the signature covering every field hash, no extra table, and every comparison is against what was verified. It handles the whole edit flow, including optional-field edits. Cost: the record grows with each field.
```json
"attributes": {
  "email":                 { "hash": "51ac…", "required": false },
  "highest_qualification": { "hash": "3d77…", "required": true },
  "location":              { "hash": "e9b4…", "required": true },
  "name":                  { "hash": "a1f3…", "required": true },
  "phone":                 { "hash": "7c20…", "required": true }
}
```

The map's keys are the verified fields, and `required` records which were required at the time, so the record needs no separate field lists. A dotted string of hashes (JWT-style) was the other shape considered; the map was chosen.

**Personal data hashes (accepted).** Keyed hashes of personal fields (phone numbers and others) leave Signals, to Sunbird RC for signing and to aggregator-dpg. This is accepted: they can't be reversed without the key, aggregator-dpg already shows the values to the coordinator, and Sunbird RC keeps nothing from a sign call. The condition is that the hash key stays a secret held only by Signals.

### 7.4 The hash key

- One secret per deployment, given to Signals like its other secrets (`VERIFICATION_HASH_KEY`).
- Signals refuses to start with verification on and no key.

**Other deployment settings.** Values are set at deploy time; all are blank while verification is off.

| App | Setting | What it is |
|---|---|---|
| Signals | `VERIFICATION_DID_HOST` | Host (and port) of the DIDs Signals trusts. Required with verification on |
| Signals | `VERIFICATION_DID_FETCH_BASE_URL` | Where Signals fetches DID documents from. Blank means `https://<VERIFICATION_DID_HOST>`; set it for an in-cluster address |
| aggregator-dpg | `CREDENTIAL_SERVICE` | `sunbird-rc`. Required with verification on |
| aggregator-dpg | `SUNBIRD_RC_URL` | Sunbird RC address used for signing and creating DIDs |
| aggregator-dpg | `SUNBIRD_RC_DID_HOST` | Host of the DIDs aggregator-dpg creates |
| aggregator-dpg | `SUNBIRD_RC_TIMEOUT_MS`, `BULK_VERIFY_ATTEMPTS`, `BULK_VERIFY_RETRY_BASE_MS` | Timeout and bulk retries; defaults 5000, 3 and 1000 |

Signals `VERIFICATION_DID_HOST`, aggregator-dpg `SUNBIRD_RC_DID_HOST` and the host of Sunbird RC's `WEB_DID_BASE_URL` must be the same value. If they differ, every verify is refused as an untrusted issuer.
- The key is never logged, never sent to aggregator-dpg and never put in the record.

**Changing the key.** Every stored hash was made with the old key; hashing the same values with a new key gives different hashes, so every Verified profile would look edited. Each row stores the key version it was hashed with (`hash_key_version`), but v1 runs with one key and does not compare the version: **in v1, changing the key means re-verifying everyone**, because the next save of each Verified profile sends it back to Pending. If a key ever has to change (for example after a leak), support for keeping the previous key beside the new one, with profiles moving over as they are re-verified, is added then; this is the same approach Signals takes for its PII key, whose stored values carry a version for a future rotation. The version is not in the signed record.

## 8. Flows (worked example)

Ganga's profile. Required: name, phone, location, highest_qualification. Optional: email, alternate_phone, skills, languages.

| Field | Verification | Value at verification |
|---|---|---|
| name | required | Ganga Devi |
| phone | required | +91 98450 12345 |
| location | required | Dharwad |
| highest_qualification | required | ITI |
| email | optional | ganga.d@gmail.com |
| alternate_phone | optional | empty |
| skills | optional | Welding, Electrician |
| languages | optional | Kannada, Hindi |

### 8.1 Verify

1. The coordinator opens Ganga (6a), checks the values and clicks Verify (6b).
2. aggregator-dpg calls API 1. Signals hashes every verification field with a value and returns `to_sign`:

   | Position | Field | Hash | Required |
   |---|---|---|---|
   | 1 | email | `51ac` | no |
   | 2 | highest_qualification | `3d77` | yes |
   | 3 | languages | `8e10` | no |
   | 4 | location | `e9b4` | yes |
   | 5 | name | `a1f3` | yes |
   | 6 | phone | `7c20` | yes |
   | 7 | skills | `b5d2` | no |

   `alternate_phone` is empty, so it is not in the record.
3. aggregator-dpg builds the record (section 5) and Sunbird RC signs it.
4. aggregator-dpg calls API 2. Signals runs its checks (section 11, API 2), including that the hashes still match the values right now.
5. Signals stores record **v-1** as **active**. Ganga is Verified, with ticks on the seven fields.

### 8.2 Edit check on every save

Every save goes through the same Signals profile update path (web form, voice bot, API, CSV re-upload). Before writing, with the profile row locked:
1. Find the profile's **active** record. If there is none, do nothing. This runs whether or not verification is still on for the domain: a profile verified before verification was switched off still loses Verified when a signed required field changes. Signals refuses to start when active records exist and `VERIFICATION_HASH_KEY` is not set.
2. Read the `attributes` map from it: each field's hash and whether it was required.
3. Hash each field's new value and compare it with that field's hash in the map.
4. While verification is on for the domain, look at verification fields **not** in the record that now have a value.

| What changed | Result |
|---|---|
| Nothing, or formatting only | Nothing |
| A **required** field | The record becomes **invalid** (reason "edited", `changed_fields`, time). Ganga is Pending. She stays live. The coordinator sees "details changed: phone" |
| An **optional** field in the record | Added to `fields_to_check_again`. The record stays active and Ganga stays Verified. That field loses its tick |
| A verification field (required or optional) **not** in the record now has a value | Added to `fields_to_check_again`. No tick until the coordinator checks it |
| An optional field in the record is cleared | Its tick goes. Nothing to check |

Undoing an edit never restores a check: changing a field back keeps it changed until the coordinator verifies again.

**New detail to check (on save).** A Verified profile has a new detail to check when an optional field in the record was changed by the participant (the edit check above), or when a verification field that is not in the record gets a value (for example an email added after the check). The edit check adds such fields to `fields_to_check_again`; the profile stays Verified, appears under Needs Review, Verify is enabled, and the next re-check signs it in.
- A field that is still empty is not flagged: there is nothing to check, and a required one carries the "Required for verification" label for the participant. Fields hidden by the form are never flagged (section 4, Hidden fields).

**A field added to the verification list later (decided in review: a manual script).** This is rare, so nothing checks for it on read, and there is no setting and no background job. When a field is added to `config.json` on an instance, a one-off backend script is run once there: it adds the field to `fields_to_check_again` of every Verified profile that has a value in it, in batches, and those profiles appear under Needs Review and stay Verified. Why: the list, the verify screen and attach then read only stored values, which keeps every read light.
- "Has a value" reuses the existing rule the go-live check applies to required fields. The rule is defined once and used by the list query, the verify screen and attach, so the three always agree.
- Showing progress such as "4 of 5 verified" comes with field-by-field verification in v2.

**Example.** Ganga adds English to her languages and fills `alternate_phone`:

| Field | New hash | Hash in record | Result |
|---|---|---|---|
| languages | `0f4a` | `8e10` | changed, optional |
| every other field in the record | same | same | same |
| alternate_phone | — | not in record | new detail |

v-1 stays active, `fields_to_check_again = ["languages", "alternate_phone"]`. Ticks: name, phone, location, qualification, email, skills. The coordinator sees "New detail to check: languages, alternate phone".

### 8.3 Re-check

Allowed only when there is no active record, or the profile has a new detail to check (8.2).

1. The coordinator checks the whole profile and clicks Verify.
2. Signals hashes every field with a value now: 8 fields, including `alternate_phone`.
3. Sunbird RC signs record **v-2**, whose `attributes` map now has eight entries, including `alternate_phone`.
4. In one transaction: v-2 becomes **active** with `fields_to_check_again` empty; v-1 becomes **superseded**. v-1's row is otherwise untouched; its `fields_to_check_again` stays as history.
5. Ticks: all eight fields.

Only the active record's row is ever read for status, ticks and edit checks.

### 8.4 Bulk upload

For each CSV row, when the uploader ticked the checkbox:
1. Onboard the row (existing route, unchanged) → `item_id`.
2. API 1 → `to_sign` and `missing_required`.
3. `missing_required` not empty → no signing; the row result says "not verified: location missing".
4. Sunbird RC sign, retried with backoff.
5. API 2 with `source: bulk_upload` and the `upload_id`.
6. Still failing after retries → the profile stays onboarded and Pending; the row result says "verification not recorded". **The upload never fails because signing failed.**

When the checkbox is optional and left unticked, rows are onboarded and stay Pending.

### 8.5 Profiles already live at switch-on

No records exist, so they show Pending and appear under Needs Review.

### 8.6 Retire

Retire is final and wipes the profile's personal data. In the same transaction as the retire, the active record becomes **invalid** with the reason "retired". The owner's hard delete does the same with the reason "deleted". The record itself holds no personal data and is kept as history. Anything reading the verification table later sees it is no longer active without checking the profile's lifecycle.

## 9. Data model: `item_verification` (Signals)

One row per signed record, linked to the profile. Profile data and schemas don't change.

| Column | Example | Meaning |
|---|---|---|
| `record_id` | `urn:uuid:3b9e…` | The record's own `id`. Unique |
| `network`, `domain`, `item_type`, `item_id` | `blue_dot`, `seeker`, `profile_1.0`, `item-555` | Which profile, the same keys as the items table |
| `level` | `verification` | Kept for VC in v2, when one table holds both kinds of row |
| `record_type` | `BlueDotsVerification` | Always this in v1 |
| `credential_service` | `sunbird-rc` | Which service signed it |
| `issuer_org_id`, `issuer_did`, `issuer_name` | `org-17`, `did:web:<sunbird host>:org-17`, `Example Organisation` | The verifying organisation |
| `verified_by` | coordinator user id | Who clicked Verify (or uploaded). Not in the signed record |
| `source` | `individual` / `bulk_upload` | How it was verified |
| `upload_id` | `u-123` | The bulk upload, when `source` is `bulk_upload` |
| `record_status` | `active` / `superseded` / `invalid` | `active`: the current record. `superseded`: replaced by a re-check. `invalid`: a required field was edited, or the profile was retired |
| `status_reason` | `edited` / `retired` | Why a record is invalid |
| `changed_fields` | `["phone"]` | Set when the record became invalid through an edit |
| `fields_to_check_again` | `["languages", "alternate_phone"]` | Optional fields the participant changed since the check, and verification fields not in the record that now have a value. Outside the signed record, because a signed record can't change |
| `verified_attributes`, `required_attributes`, field hashes | from the record | Plain copies of the signed values, made at attach so a save doesn't parse the JSON. Never edited separately. The hash column follows the shape chosen in 7.3 |
| `normalisation_version`, `hash_key_version` | `1`, `1` | The rules and key versions the hashes were made with, set by Signals at attach (the current ones, since check 8 recomputes with them). Not in the signed record |
| `signed_record` | the full JSON | Exactly what Sunbird RC returned |
| `issued_at` | from the record | When it was signed |
| `signature_checked_at` | timestamp | When Signals checked the signature (once, at attach) |
| `created_at`, `updated_at` | timestamps | Row times |

**Rules**
- At most one `active` row per profile, enforced when a row is saved (the profile row is locked) and by a unique partial index on `item_id` where `record_status = 'active'`, which stops a second active row even if a path forgets the lock. A later phase that allows more than one drops that index.
- Rows are never deleted or rewritten; only `record_status`, `status_reason`, `changed_fields` and `fields_to_check_again` change.
- No personal data in the table.
- Index on active rows by profile, for the coordinator's list and the edit check.

**Where the profile's status lives (decided in review):** a column on the profile, `items.verification_status` (`pending` | `verified`, default `pending`). Why: aggregator lists, search and voice-bot queries ("only verified profiles") need a plain indexed filter.
- Updated in the same transaction as every `item_verification` change: attach (`verified`), a required-field edit that invalidates the record (`pending`), retire (`pending`). Superseding a record and the field-list script (8.2) keep it `verified`.
- A test checks that the column always matches the active row.
- Attach and invalidate clear the item-fetch cache (`invalidateItemFetchCache`), as the lifecycle route does. They don't change `items.updated_at`, because verifying isn't a profile edit.
- Adding a column with a default doesn't rewrite the table, so it is quick on a large `items` table.
- Index: `items (network, domain, type, verification_status) WHERE lifecycle_status = 'live'`.
- "Not applicable" (verification off for the domain) comes from `config.json`, not from the column.

**The upload a profile came from:** `items.source_id` (nullable text). `/admin/participant` sets it to the request's `source_id` when it creates or updates a profile. Attach check 3 compares a bulk-upload draft's `upload_id` with it, so a participant who already had an account still verifies from a later upload. It never appears in an item response or a request body.

## 10. Trusting the organisation's DID

### 10.1 The problem

Signing works like a seal and a public sample of it. Each organisation's private key (the seal) is held by Sunbird RC; its public key (the sample) is published in `did.json` at its DID. Signals checks a record's signature against the public key at the DID **the record itself names**.

That proves the record was signed by that DID's key and not changed since. It does **not** prove the DID belongs to the organisation the record claims:
1. **An outside key.** Someone publishes their own `did.json` at `did:web:evil.com:x`, writes `"organisationId": "org-17"`, and signs with their own key. The signature checks out against their own `did.json`.
2. **The wrong organisation's key.** A bug in aggregator-dpg signs an org-17 record with org-18's DID. The signature is genuine.

Either needs aggregator-dpg's service login to leak, or a bug, because only aggregator-dpg can attach records. But if it happens, "Verified by Example Organisation" means nothing.

### 10.2 The solution

- **Rule A:** every DID lives on the deployment's own Sunbird RC host, and only aggregator-dpg can create DIDs there.
- **Rule B:** each organisation's DID is named after its org id, `did:web:<sunbird host>:org-17`. aggregator-dpg creates it when the organisation is approved (Sunbird RC accepts the whole DID as the id; tested).

Signals then checks every record:
1. The DID's host is the configured Sunbird RC host.
2. The DID's last part equals the record's `organisationId`. Both values come from the same record, so Signals needs no list of organisations.
3. The signature matches the public key in that DID's `did.json`. The file existing on our host is itself the proof that the organisation was approved; a missing file (404) is rejected.

| Record | Our host? | Name = organisationId? | Signature? | Result |
|---|---|---|---|---|
| Genuine: `…:org-17`, claims org-17 | ✓ | ✓ | ✓ | Accepted |
| Outside key: `did:web:evil.com:x`, claims org-17 | ✗ | — | — | Rejected |
| Wrong organisation: `…:org-18`, claims org-17 | ✓ | ✗ | — | Rejected |
| Edited after signing | ✓ | ✓ | ✗ | Rejected |

**Why this is enough:** a DID on our host can only have been created by aggregator-dpg (rule A), and on our host the DID named `org-17` was created for org-17 (rule B).

**What it depends on**
- Only aggregator-dpg must be able to create DIDs on Sunbird RC: Sunbird RC must be reachable only from aggregator-dpg inside the cluster, with only `GET /<id>/did.json` public. How this is done is decided later, before deployment; the trust rule depends on it. Otherwise someone could create `…:org-99` before org-99 is approved.
- Every organisation that can verify has a DID: existing organisations through the `create-dids` script in `adhoc-scripts`, new ones at approval (`approveOrg`, also used by the network admin's team setup) (section 12). The root gets none in v1.
- Before creating, aggregator-dpg checks `GET /did/resolve/<did>` (200 exists, 404 create), because a duplicate gives a plain 500 from Sunbird RC (the existing key is not overwritten).
- Sunbird RC doesn't validate the id, so aggregator-dpg allows only `A–Z a–z 0–9 . _ -` in organisation ids (UUIDs are fine; a `:` breaks the `did.json` address).
- The org id also stays in `alsoKnownAs` in `did.json`.

**What Signals can't check:** a record that is consistent but for the wrong organisation (org-18 and org-18's DID for an org-17 coordinator). aggregator-dpg signs only with the organisation of the coordinator who clicked Verify; Signals checks that the acting coordinator is the participant's onboarding coordinator.

**Alternatives not taken**
- **Signals keeps its own organisation → DID list:** needs a new API for aggregator-dpg to register DIDs, and Signals would start storing aggregator organisations, which it doesn't know today. Two copies of the same fact.
- **No check, trust aggregator-dpg:** a bug or a leaked service login could attach a record for any organisation.

## 11. APIs

All changes to existing routes are additive. Without the new fields, existing routes behave as today.

| # | Route | New / changed | Caller |
|---|---|---|---|
| 1 | Signals `POST /api/v1/admin/participant/decrypt` | changed: `verification: true` | aggregator-dpg |
| 2 | Signals `POST /api/v1/aggregator/item/verification/attach` | **new** | aggregator-dpg |
| 3 | Signals `GET /api/v1/aggregator/dashboard` | changed: `verification` tabs | aggregator-dpg |
| 5 | Signals `GET /api/v1/item/fetch` | changed: verification block | Signals UI |
| 6a | aggregator-dpg `GET /v1/participants/:itemId/verification` | **new** | aggregator portal |
| 6b | aggregator-dpg `POST /v1/participants/:itemId/verify` | **new** | aggregator portal |
| 6c | aggregator-dpg `POST /v1/bulk-uploads/:id/start` | changed: `verification_confirmed` | aggregator portal |
| 6d | aggregator-dpg `GET /v1/bulk-uploads/:id`, `errors.csv` | changed: verification counters | aggregator portal |
| 6e | aggregator-dpg `GET /v1/dashboard` | changed: passes the tabs through | aggregator portal |
| 7 | Signals `GET /api/v1/network/schemas` | changed: `include_config=true` | Signals UI (profile form) |
| 8 | Signals `GET /api/v1/network/item/fetch` and the peer `fetch_local` / `count_local` | changed: `verification_status`, `verified` filter | Signals UI (pin card, profile modal), discover fallback, peers |
| 9 | Signals `POST /api/v1/network/item/discover` | changed: `verification_status`, `verified` filter | Signals UI (list grid) |
| 10 | signals-search `POST /v1/search` | changed: `verification_status`, `verified` filter | Signals discover route |
| 11 | Signals `GET /api/v1/action/:action_id/contact-details` | changed: `verification_status` on `other_actor.item` | Signals UI (profile modal) |

The onboard route (`POST /api/v1/admin/participant`) is **unchanged**: the bulk worker gets `to_sign` from API 1, like the Verify click.

Signals routes called by aggregator-dpg use its service login plus the acting organisation (the coordinator's Signals organisation), as today.

### API 1: `POST /api/v1/admin/participant/decrypt` (changed)

**Why:** the verify screen and the signing step need the verification values, the required/optional lists, what is missing, what changed, and the hashes to sign. This route already returns decrypted values with the ownership rule.

**Request:** one new optional field.
```json
{ "item_ids": ["item-555"], "verification": true }
```
When `verification` is `true` and `fields` isn't given, `item_state` holds only the verification fields, decrypted.

**Response 200:** today's shape, plus on each profile:
```json
"verification": {
  "status": "pending",
  "required": ["highest_qualification", "location", "name", "phone"],
  "optional": ["alternate_phone", "email", "languages", "skills"],
  "missing_required": [],
  "changed_fields": ["phone"],
  "fields_to_check_again": [],
  "verified_by": null,
  "verified_at": null,
  "to_sign": {
    "attributes": {
      "email":                 { "hash": "51ac…", "required": false },
      "highest_qualification": { "hash": "3d77…", "required": true },
      "languages":             { "hash": "8e10…", "required": false },
      "location":              { "hash": "e9b4…", "required": true },
      "name":                  { "hash": "a1f3…", "required": true },
      "phone":                 { "hash": "b842…", "required": true }
    }
  }
}
```

| Field | Meaning |
|---|---|
| `status` | `pending` / `verified` / `not_applicable` |
| `missing_required` | Required fields that are empty and not hidden (section 4, Hidden fields). When not empty, `to_sign` is `null` |
| `changed_fields` | From the last invalid record |
| `fields_to_check_again` | Every new detail to check, including fields added to the verification list since the check (8.2) |
| `to_sign` | Hashes of the **current** values, worked out fresh, for signing. Not a record of a past check; the status still comes only from the stored status, which follows the active record. No values, and the key never leaves Signals |

**Errors:** unchanged (401; 400 when the acting organisation is missing; profiles the coordinator doesn't own go to `skipped`).

### API 2: `POST /api/v1/aggregator/item/verification/attach` (new)

**Why:** the only way a profile becomes Verified. aggregator-dpg sends the record Sunbird RC signed; Signals checks it and stores it.

**Callers:** aggregator-dpg (after a Verify click, and its worker for each CSV row). The coordinator is taken from the acting organisation, never from the body.

**Request**
```json
{
  "item_id": "item-555",
  "source": "individual",
  "upload_id": null,
  "signed_record": { "…": "exactly what Sunbird RC returned" }
}
```

**Checks, in order**

| # | Check | Error |
|---|---|---|
| 1 | Verification is on for the profile's domain | 409 `VERIFICATION_NOT_ENABLED` |
| 2 | The profile exists and the acting coordinator onboarded it | 404 `ITEM_NOT_FOUND_OR_FORBIDDEN` |
| 3 | The profile can be verified now (section 4). A draft with `source: bulk_upload` is accepted only when `upload_id` matches the profile's recorded upload | 409 `NOT_VERIFIABLE` |
| 4 | Well formed: type `BlueDotsVerification`, `profileRef` = `item_id`, all keys present | 400 `INVALID_RECORD` |
| 5 | DID trusted: our host, ends with `organisationId`, the proof's key belongs to that DID | 422 `UNTRUSTED_ISSUER` |
| 6 | `did.json` fetched (cached) | 422 `UNKNOWN_ISSUER` (404); 503 `ISSUER_UNREACHABLE` (safe to retry) |
| 7 | Signature valid | 422 `INVALID_SIGNATURE` |
| 8 | Matches the profile now: same filled fields, current required list, every hash (recomputed with the current rules and key) | 409 `DETAILS_CHANGED` (+ `changed_fields`) |
| 9 | Something to check: no active record, or a new detail to check (8.2) | 409 `NOTHING_TO_CHECK` |

**Then, in one transaction with the profile row locked:** store the new record as active (with `verified_by`, `source`, `upload_id`, `signature_checked_at`) and mark the old active record superseded. Going live is not touched.

**Response 201**
```json
{
  "record_id": "urn:uuid:3b9e1a7c-…",
  "item_id": "item-555",
  "status": "verified",
  "verified_at": "2026-12-04T15:00:00Z",
  "verified_by": "coordinator-42",
  "superseded_record_id": null
}
```
Sending the same record (same `id`) again returns 200 with the same response and creates nothing, while that record is still the profile's active one. Once it is invalid or superseded (for example the participant edited a required field before the retry), the repeat is refused with 409 `RECORD_NOT_ACTIVE`.

### API 3: `GET /api/v1/aggregator/dashboard` (changed)

**Why:** this route already feeds the My Blue Dots table; verification lives in that table.

**Request:** one new optional parameter, `verification` = `all` (default) / `needs_review` / `verified`. (`status` already exists and means activity.)

| Tab | Rows |
|---|---|
| `all` | Today's list, unchanged (live and draft) |
| `needs_review` | Live profiles with no active record; Verified profiles with a new detail to check (8.2) |
| `verified` | Profiles with an active record |

A Verified profile with a new detail to check appears in both Needs Review and Verified.

**Response:** today's shape, plus `rollup.verification = { needs_review, verified }` (over the coordinator's whole list) and on each row:
```json
"verification": {
  "status": "verified",
  "can_verify": true,
  "changed_fields": [],
  "fields_to_check_again": ["languages", "alternate_phone"],
  "verified_at": "2026-12-04T10:00:00Z",
  "verified_by": "coordinator-42"
}
```
`can_verify` tells the portal whether to show the Verify action. The verification state is read directly from `item_verification` (through the index on active rows), not from the metrics table that refreshes on a timer, so a verified profile moves tabs immediately.

**Errors:** unchanged, plus 400 for an unknown `verification` value.

### API 5: `GET /api/v1/item/fetch` (changed)

**Why:** the Signals UI already loads the participant's own profiles with this route (always `created_by` = the signed-in user).

**Response:** each profile gets
```json
"verification": {
  "status": "verified",
  "verified_fields": ["email", "highest_qualification", "location", "name", "phone", "skills"]
}
```
`verified_fields` = fields in the active record, minus `fields_to_check_again`, minus fields now empty. Empty when Pending.

**Not returned to the participant:** who verified, the organisation, the date, `to_sign`, hashes, the signed record, `changed_fields`, `fields_to_check_again`.

The "Required for verification" labels come from `config.json` (API 7). The warning before editing is a UI rule on `verified_fields`. The route's 1-second cache per user is fine.

### API 6: aggregator-dpg routes (called by the aggregator portal)

6a and 6b check the `profiles.verify` permission, added to the Coordinator role in v1 (section 2), and act only on the signed-in coordinator's own participants. 6c, 6d and 6e keep their existing permissions (below). Network Admin and Org Onboarder also hold the permission, but these are coordinator routes, and Signals accepts a record only from the coordinator who onboarded the participant.

**6a. `GET /v1/participants/:itemId/verification` (new): the verify screen.** Calls API 1. Returns `item_id`, `values`, `status`, `required`, `optional`, `missing_required`, `changed_fields`, `fields_to_check_again`, `verified_by`, `verified_at`, and `review_version` (an opaque marker of exactly what the screen showed). `to_sign` stays on the server. Errors: 401, 403, 404.

**6b. `POST /v1/participants/:itemId/verify` (new): the Verify click.** Body `{ "review_version": "…" }`. Gets a fresh `to_sign`; if it doesn't match `review_version`, stops, so a coordinator never signs values they didn't see. Then runs the shared signing flow with one quick retry. 200 `{ "status": "verified", "verified_at": "…" }`.

| Error | When |
|---|---|
| 409 `DETAILS_CHANGED` (+ `changed_fields`) | The profile changed after the screen opened |
| 409 `NOTHING_TO_CHECK` | Verified with nothing new |
| 409 `NOT_VERIFIABLE` | Draft, paused or retired |
| 422 `MISSING_REQUIRED` (+ fields) | A required field is empty |
| 503 `VERIFICATION_UNAVAILABLE` | Signing or attaching failed after the retry: "Couldn't verify right now, try again" |
| 401 / 403 / 404 | As 6a |

**6c. `POST /v1/bulk-uploads/:id/start` (changed): the checkbox.** New field `verification_confirmed: true | false` beside `attestation`, only when verification is on for the participant type. Ticking it verifies every complete row, but it needs no separate check: only a coordinator can start an upload, and every coordinator holds `profiles.verify` through the base role it gets by membership, so anyone who can upload can verify. If coordinators ever stop holding `profiles.verify` by default, the start must then refuse a ticked upload from someone without it.
- `mandatory` and not `true` → 400 `VERIFICATION_CONFIRMATION_REQUIRED`.
- `optional` and `false` → rows are onboarded and stay Pending.
- Recorded in the consent ledger like the attestation (wording version, uploader), and on the upload row for the worker.
- Wording, from the deployment's consent config: "I confirm that the details in this file have been verified, and profiles with complete verification fields can be publicly tagged as 'Verified'."

**6d. `GET /v1/bulk-uploads/:id` and `errors.csv` (changed).** New counters `verified`, `not_verified_missing_fields`, `verification_not_recorded`; `errors.csv` gives the reason per row.

**6e. `GET /v1/dashboard` (changed).** Passes the `verification` tab through to API 3 and returns its row block and counts.

### API 7: `GET /api/v1/network/schemas` (changed)

**Why:** the Signals UI needs `config.json` settings: in v1 the required verification fields, for the "Required for verification" label; later, the settings moved out of `network.json`.

**Request:** one new optional query parameter, `include_config=true` (default `false`).
- Without it, or `false`: the response is exactly as today. `config.json` isn't read for the request, and existing entries are unchanged.
- With `true`: the same entries as today, plus one entry per network of kind `config` holding that network's `config.json`, filtered by `network` like the `network_config` entries. A network without `config.json` gets no entry (everything off).

```json
{
  "cache_key": "…",
  "kind": "config",
  "network": "blue_dot",
  "schema": { "domains": { "seeker": { "verification": { "enabled": true, "fields": { "required": ["name", "phone", "location", "highest_qualification"], "optional": ["email", "alternate_phone", "skills", "languages"] } } } } }
}
```

**Errors:** 400 when `include_config` isn't `true` or `false`; otherwise unchanged. **Caller:** the Signals UI only (profile form). The UI picks entries by kind, so the extra kind changes nothing it reads today.

### API 8: Signals network item fetch (changed)

**Why:** the card that opens from a map pin (desktop popup, mobile bottom sheet) and the profile modal's masked view fetch profiles through this route, and the discover route's native fallback uses it across instances. Each needs the status, and the fallback needs the filter. Replaces the earlier `verified` on a by-id fetch, because the status is now a plain column (section 9).

| Route | Who calls it | Change |
|---|---|---|
| `GET /api/v1/network/item/fetch` (public) | Signals UI (pin card, profile modal's masked view, browse) and the discover fallback | New query parameter `verified=true`; each item gets `verification_status` |
| `POST /api/v1/network/item/fetch_local` (peers only) | Other Signals instances | Same `verified` in the body; each item gets `verification_status` |
| `POST /api/v1/network/item/count_local` (peers only) | Other Signals instances | Same `verified`, so totals count only Verified profiles when asked |

- `verified: true` returns only profiles whose stored status is `verified`; absent or `false` returns exactly what it returns today.
- Each item gets `"verification_status": "pending" | "verified"`, on every row.
- Errors: unchanged, plus the existing 400 validation error when `verified` isn't a boolean.
- `/network/item/markers` is unchanged: `verified` is left out of its parameters, so pins and clusters stay as they are.
- An older peer ignores `verified` and sends no `verification_status`; its items are treated as `pending` and dropped when `verified: true` was asked. Until every instance is upgraded, an older peer's count can still include unverified profiles.

### API 9: Signals `POST /api/v1/network/item/discover` (changed)

**Why:** the Signals list grid calls this route; it forwards to signals-search (API 10) and falls back to the native fetch (API 8).
- Body: optional `verified` (`true` = only Verified; absent or `false` = as today).
- Each item gets `verification_status`: passed through from signals-search, or taken from API 8 on the fallback (missing = `pending`, dropped when `verified: true`).
- Errors: unchanged, plus the existing 400 when `verified` isn't a boolean. Stays unauthenticated, as today: the status is public, like the tag.

### API 10: signals-search `POST /v1/search` (changed)

**Why:** list cards come from this search, and aggregator lists, the voice bot and the Signals list need "only Verified".
- Request: optional `message.intent.verified` (inside `intent`, which the result cache key covers). `true` filters on `items.verification_status = 'verified'`; absent or `false` = as today.
- Response: each item in `message.items` gets `verification_status` (`pending` | `verified`), read from `items` (search already joins it, so nothing changes in how data reaches search).
- Errors: unchanged, plus the existing 400 when `verified` isn't a boolean.
- Caller: the Signals discover route (API 9); the voice bot can send it once its side is built.
- Performance: the new `items` index; filtered relevance scans already keep going instead of returning short pages (`hnsw.iterative_scan = strict_order`), so a rare filter is slower but correct.

### API 11: Signals `GET /api/v1/action/:action_id/contact-details` (changed)

**Why:** the profile modal (the other person's profile, opened from My Actions) switches to this route once contact details are revealed after a connection; without the status there, the tag would disappear in exactly that view.
- Response: `other_actor.item` gets `verification_status` (`pending` | `verified`), in both the masked and the revealed view. Nothing else changes, and there are no new errors.
- The route already builds `other_actor.item` with the same fetch and the same item response shape as API 8, so the field comes from that change; no separate code.

### Mapping to the high-level design's endpoints

| High-level design | This design |
|---|---|
| aggregator-dpg `POST /v1/profile/verify/{profileId}` | 6b. No progress, notes or evidence (whole profile in one go). Signals works out the hashes, not aggregator-dpg |
| aggregator-dpg `POST /v1/profile/verification/list` | API 3 / 6e, the existing My Blue Dots list |
| aggregator-dpg `GET /v1/profile/verification/read/{profileId}` | API 1 / 6a |
| Signals `POST /api/v1/aggregator/item/verification/attach` | API 2, same path |
| Signals `GET /api/v1/item/verification/list/{itemId}` | API 5, the participant's own profile read; APIs 8–10 for the tag on cards |
| "Existing profile update: Signals checks the hash" | The edit check (8.2), per field |
| revoke, `update-status` | Not in v1 (revoke out) |
| `callback/invalidated` (Signals → aggregator-dpg) | Not needed in v1: the list reads status from Signals. Needed for VC in v2 |
| credential offer, credential-service callbacks, credential types, issuer list | VC only |
| signals-search filters | A `verified` filter and the status in results (API changes pending approval) |
| `verification-setting/update` | The `verification` block in `config.json` |
| `credential-service/create` | The Credential-Service adapter picked in deployment config (`sunbird-rc`); one Sunbird RC per deployment (decided later, before deployment) |
| `issuer/create` | A DID created automatically: new organisations at approval, existing ones by the `create-dids` script in `adhoc-scripts`; none for the root in v1 |

## 12. aggregator-dpg: shared signing package

A shared package (for example `packages/profile-verification`), used by both the API (Verify click) and the worker (CSV rows), following the existing pattern of `packages/signalstack-writer`.

| Part | What it does | Used by |
|---|---|---|
| Credential-Service interface + Sunbird RC adapter | `registerIssuer`, `resolveIssuer`, `signRecord` (12.1) | Verify flow, DID creation at approval |
| `verifyProfile(itemId, coordinator, source, uploadId)` | API 1 → build the record (issuer DID, org id, record id, time) → `signRecord` → API 2 | Verify click; worker |
| Outcome | `verified`, `missing_required`, `details_changed`, `signing_failed`, `attach_failed`, … | Each caller maps it to its own message |

- **One copy** of the record-building and signing logic, so the two paths can't drift apart.
- **Retry rules stay with each caller:** the Verify click retries once quickly (a person is waiting); the worker retries with backoff, then marks the row.
- **One place** that knows Sunbird RC's address and error quirks: a sealed Vault gives a plain 500 on signing, which is treated as retryable. A duplicate DID also gives a plain 500 but is not retryable; checking `GET /did/resolve` before creating avoids it.
- **No token in v1:** aggregator-dpg calls Sunbird RC without a token; access is to be restricted by the network (decided later, before deployment).
- **VC in v2:** `verifyProfile` branches on `verification.level`. v1 builds only the `verification` branch and no VC code. v2 adds a `vc` branch (Sunbird RC credentials service with the actual values and a schema, then attach a VC reference) without changing the callers.

**DID creation.** Rule: every organisation that can verify has a DID; every path that makes such an organisation active creates it. All creation goes through `registerIssuer`:
1. `GET /health`, which reports Vault; if Vault is sealed or down, nothing is created and the step is tried again later.
2. Look up the DID (`GET /did/resolve`); create it (`POST /did/generate` with `id: did:web:<sunbird host>:<org id>`, `alsoKnownAs: ["bluedots-org:<org id>"]`) only if it is missing, so a repeat never makes a duplicate.
3. Sign a small test record (`{"@context":[{"@vocab":"https://bluedotseconomy.org/ns/verification#"}],"check":true}`) with the DID, also when it already existed. Success means the key is in Vault. A failure means a DID without a key (Vault failed between the health check and the create): it is logged and reported for the manual fix below.

| Case | Where | Why |
|---|---|---|
| Existing instances: every organisation that exists today | A `create-dids` script in `adhoc-scripts`, run once per instance, following the pattern of the other scripts there: standalone (reads active organisations from the aggregator-dpg database and calls Sunbird RC directly), a dry run unless given `--apply`, a schema guard, safe to re-run, output of ids and counts only. It lists any DID without a key | One-off work for existing data belongs with the other one-off scripts, not in the release |
| A new organisation | Organisation approval (`approveOrg`), the one step that makes a pending organisation active, which already exists on `feature`. The network admin's team setup (aggregator-dpg#1234) creates its organisation as pending and approves it through `approveOrg`, so the same hook covers it. If Sunbird RC is down, the approval still goes through, and re-running `create-dids` creates the DID | One hook in the only step that makes an organisation active; any later path that activates an organisation another way must also call `registerIssuer` |

**No DID for the root (the network organisation) in v1, and nothing at start-up.** Nobody signs as the root: coordinators sign with their own organisation's DID, and the network admin verifies through its team's coordinator account, so with its team's DID. Start-up and bootstrap don't change and never call Sunbird RC. If network-wide verification is built later, the root's DID is created then through `registerIssuer`.

**A DID without a key (manual fix, tested).** Sunbird RC has no delete. In its identity database: `DELETE FROM "Identity" WHERE id = '<full DID>';`, then run `create-dids` again. Nothing in Vault needs cleaning. Until then, Verify for that organisation fails and the reason is logged.

The aggregator-dpg Default organisation is being removed (aggregator-dpg#1230, #1231) and a fresh install no longer gets one; while it exists it is covered like any other active organisation.

### 12.1 Credential-Service interface

The package follows the Credential-Service interface of the high-level design (its section 4.4): aggregator-dpg calls a Credential-Service only through this interface, and each service has an adapter. Sunbird RC is the adapter in v1. The deployment picks it in its deployment config (`sunbird-rc`, the only allowed value in v1), and every record stores it in `credential_service`.

| Operation | Purpose | Level | v1 | Sunbird RC adapter |
|---|---|---|---|---|
| `registerIssuer(orgId)` | Create the organisation's DID and key; returns the existing DID if there is one | Both | **Built** | `GET /did/resolve/<did>` → `POST /did/generate` if not found |
| `resolveIssuer(did)` | Get an issuer DID's document and public keys | Both | **Built** | `GET /did/resolve/<did>` |
| `signRecord(did, record)` | Sign a Verification record with the organisation's Ed25519 key | Verification | **Built** | `POST /utils/sign` |
| `publishSchema` | Register a credential type | VC | Interface only | `POST /credential-schema` |
| `issue` | Sign and store a VC | VC | Interface only | `POST /credentials/issue` |
| `getCredential` | Fetch the full VC | VC | Interface only | `GET /credentials/<id>` |
| `verify` | Check signature, expiry and status | VC | Interface only | `POST /credentials/verify` |
| `revoke` | Revoke a VC | VC | Interface only | `DELETE /credentials/<id>` |
| `createWalletOffer` | Make an OpenID4VCI offer link or QR | VC | Interface only | `POST /oid4vc/offer` |
| `requestPresentation` / `verifyPresentation` | Ask a wallet for a VC and check it (OpenID4VP) | VC | Interface only | `POST /vp/request`, `GET /vp/status/<id>` |

- **Two parts:** the Verification part (the three built operations) and the VC part (the rest), which extends it. The v1 Sunbird RC adapter implements the Verification part only. The VC part is declared, with its inputs and outputs, and implemented after v1; `level: "vc"` is refused at startup until a VC adapter exists.
- **Signals doesn't use the interface.** It checks signatures itself from the public `did.json` (section 10), which works for any provider that uses `did:web` and Ed25519.
- **No DID mapping stored.** The high-level design keeps an orgId-to-DID mapping in aggregator-dpg; v1 doesn't need one, because the DID is built from the org id (section 10).
- **Other providers** (Ooru or others) add an adapter; the callers don't change.

## 13. UI (both desktop and mobile, 390×844)

**Signals (participant)**
- Verified / Pending status on their own profile.
- A tick next to each field in `verified_fields`.
- "Required for verification" label on the required verification fields (from `config.json`, API 7), in the profile form.
- A warning in the profile form when they change a field in `verified_fields`: the Verified tag will be removed until their coordinator checks the profile again (required field), or the field will lose its tick (optional field).
- A "Verified only" chip in the list view's Filters panel (a new "Verification" group, existing chip style; Signals has no switch component), with the usual applied-filter chip. Not in the map view.
- The warning before editing a verified field is inline, under that field, and appears only once its value differs from the verified value (gone again if changed back). No confirmation dialog on save.

**Signals list and map (others)**
- A Verified tag on profile cards: the list grid, the profile modal, the match-score card and the card that opens from a map pin, on desktop and mobile. Not on pins or clusters, or the share page.

**Aggregator portal (coordinator)**
- My Blue Dots table: tabs All / Needs Review / Verified with counts; the existing cards and search box stay; Verify and data download are the main row actions, add/edit/delete secondary.
- Row states: "details changed: phone", "new detail to check: languages".
- Verify screen: required and optional values, missing required fields, one Verify button, "Verified by" and date on Verified profiles.
- Bulk upload: the confirmation checkbox (mandatory or optional per config), right under the existing attestation and in the same style, and the verification counts in the result.
- Verify sits at the right of the All / Needs Review / Verified tabs row and is always shown: disabled, with a tooltip that opens at once on hover or keyboard focus (tap on phones), until exactly one Verify-able profile is selected ("Select a profile to verify.", "Only one profile can be verified at a time. Select one profile.", already Verified with nothing new, or a draft). Selecting rows also shows the existing export actions. The popup opens only from Verify; clicking a row does not open it. The list never shows field values; the popup loads one profile's fields when it opens.
- The existing shield next to a participant's name (drawn today but never set) shows for Verified profiles. On phones the status pill also shows under the name, because the table scrolls sideways.
- A Verification column in Recent uploads: verified, not verified (details missing), verification not recorded.

Screen prototypes (desktop and mobile) were reviewed on 8 Dec 2026; the decisions above come from that review.

## 14. Differences from the high-level design, and why

| High-level design | This design | Why |
|---|---|---|
| Progress kept per attribute in aggregator-dpg; status Verified when all required pass | Whole profile in one go; no progress | v1 has no partial status |
| One `attributes_hash`: plain SHA-256 over all values (JCS), worked out by aggregator-dpg | Keyed hash per field (a map of fields), worked out by Signals | A plain hash of a phone number can be reversed by trying every number; per-field hashes are needed for the edit rules; the values and the key stay in Signals |
| Any edit to a verified attribute makes the record invalid | Only a **required** field edit; optional edits go to `fields_to_check_again` | Optional fields never block Verified, so changing one shouldn't remove it |
| Record `@context`: a Blue Dots schema URL | Inline `@vocab` | Sunbird RC signing failed in testing without an inline vocabulary |
| — | The `attributes` map (hash and `required` per field) in the record; rules and key versions in Signals columns | Required/optional rule; a rule or key change must not send profiles to Pending (section 5.1) |
| `profileRef`: a URL | The Signals item id | Only Signals reads it at this level, and a record that never changes shouldn't carry an instance address; v2 VCs can carry a URL (section 5.1) |
| — | Columns `verified_by`, `source`, `upload_id`, `changed_fields`, `fields_to_check_again`, version copies | Coordinator kept outside the record; bulk-upload history; "details changed: phone"; per-field ticks |
| `record_status` includes revoked (VC also suspended, expired) | Not used in v1 | Revoke is out; VC not built |
| VC columns `vc_hash`, `valid_from`, `valid_until` | Left out of v1 | They would stay empty; adding them in v2 is a simple migration |
| Issuer DID chosen freely; aggregator-dpg keeps an orgId → DID mapping | DID = `did:web:<sunbird host>:<org id>`; no mapping stored | Lets Signals check the DID belongs to the organisation, and aggregator-dpg find the DID, with no stored mapping (section 10) |
| Signals tells aggregator-dpg when a record becomes invalid (callback) | No callback in v1 | The coordinator's list reads status from Signals; needed for VC revoke in v2 |
| `verificationConfig` with `attributes` and `required` lists | A `verification` block per domain in a separate `config.json`, with `required` and `optional` lists | Keeps feature settings out of `network.json`; filled optional fields are signed too |
| Admin APIs for settings, credential service and issuers | `config.json` settings; Credential-Service picked in deployment config; DID at approval and by the `create-dids` script | No admin screens in v1 |
| Search filter on verification status | In v1: a `verified` filter in signals-search and the Signals fetch | Decided in review: search already joins the profile table, so the stored status (section 9) gives an indexed filter with no change to how data reaches search, and aggregator lists, search and voice-bot queries need "only Verified" |

## 15. Open questions

1. **Record contents:** confirm with the high-level design's author (organisation id in, coordinator id out, `@context`, the `attributes` map, `profileRef` as the item id).

## 16. Sunbird RC: what this design relies on

**Covered by the Sunbird RC design:** Sunbird RC v2.1.0.1 with Postgres, Vault and the identity service only; the four APIs v1 uses (`GET /did/resolve`, `POST /did/generate`, `POST /utils/sign`, `GET /<org id>/did.json`), who calls each and when; local test results. aggregator-dpg makes its three calls through the Credential-Service interface (12.1).

**Decided later, before deployment:**
- Sunbird RC reachable only from aggregator-dpg, with only `GET /<id>/did.json` public; no token in v1 (Sunbird RC's own login can't restrict callers in this release).
- A permanent HTTPS host per deployment for `did.json` (it is part of every organisation's DID and can't change later).
- Vault in production (supported version, automatic unsealing, owner) and backups of both Vault and the identity service database.
- Organisation key rotation (not available in v1).

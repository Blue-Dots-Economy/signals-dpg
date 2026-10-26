# Multilingual Signals Design

**Audience:** the technical architect and the product owner, who need to understand how Signals becomes usable in Hindi, Marathi, Kannada, Telugu, Odia and English. This covers the screens, the schema-driven forms and cards, other people's profiles, search and notifications. It explains what the user will see, what product must decide, and how the system is built to deliver it.

---

## Contents

1. [Introduction](#1-introduction)
2. [Background & Problem Statement](#2-background--problem-statement)
3. [Key Design Problems](#3-key-design-problems)
4. [Design](#4-design)
5. [Data Model](#5-data-model)
6. [API Spec](#6-api-spec)
7. [Summary](#7-summary)

---

## 1. Introduction

This document describes how Signals gives each user a native experience in their chosen language. The experience covers the app itself, the forms and cards generated from each network's schema, and the profiles other users have created. Search and matching must work regardless of the language a profile was written in.

Terms used throughout:

- **Language preference** — the language a user has chosen. It is stored on their account and follows them across devices.
- **Code** — the stable value stored in the database for a choice the user makes, for example the enum value `ITI` or the concept ID `job_role:electrician`. Codes never change with language.
- **Label** — the human-readable text shown for a code in a given language, for example `आईटीआई` or `बिजली मिस्त्री`.
- **Vocabulary** — a curated list of concepts (job roles, trades, qualifications), each with a code, a verified label in every language, and alternative spellings (aliases) in every language and script.
- **Verbatim** — text shown exactly as the user typed it: names, institutions, free-form messages.

The design covers:

- storing a user's language preference (§4.2);
- translating the network schema: field names, options, sections and statuses (§4.3);
- replacing most free text with vocabularies that have verified translations (§4.4, §4.5);
- what happens when a user's entry is not in a vocabulary (§4.6);
- search and relevance matching with any embedding model (§4.7);
- notifications in the recipient's language (§4.8);
- migrating existing data, and rollout (§4.9, §4.10).

---

## 2. Background & Problem Statement

### Background

Signals is localized at the app-shell level only. The UI uses i18next with locale files for English, Hindi and Kannada, bundled at build time and selected by a dropdown that remembers the choice in the browser (`docs/design/ui-localization-design.md`). That design deliberately excluded schema content and user data. Everything a user actually reads on a form or card is therefore English:

- field titles, descriptions and placeholders;
- enum option labels;
- form section titles;
- action and status labels;
- everything other users typed in.

These come from the network's `network.json`, which is English-only. The schema drives most of each Signals screen, so most of the screen is English.

Search (signals-search) embeds a profile's `vectorize` fields as raw text, using BGE-M3 by default. It narrows free-text queries with a substring match over raw stored values. Notifications are moving to notification-service (NS) templates, which already support a `locale` per template but receive none from Signals today.

An inventory of the four example networks shows where the text actually is:

| Network | Choice (enum) fields | Free-text fields | Other (numbers, dates, location) |
|---|---|---|---|
| blue_dot | 23 | 27 | 12 |
| purple_dot | 11 | 9 | 9 |
| yellow_dot | 11 | 9 | 6 |
| orange_dot | 4 | 4 | 6 |

### Problem Statement

**Problem 1 — The language choice doesn't follow the user.**
*Core challenge:* a preference held in one browser is lost on a new device and is unknown to notifications.
A user who picks Hindi on their phone sees English on a shared computer, and emails sent to them can't know which language to use.

**Problem 2 — The schema-driven screens are English.**
*Core challenge:* field names, options, sections and statuses live in `network.json`, which has no translations.
Translating only the app shell leaves most of each form and card in English.

**Problem 3 — Other users' content is in the author's language.**
*Core challenge:* a profile written in Marathi must read natively for a Telugu viewer, and every Telugu viewer must see exactly the same thing.
Users keep editing their profiles, so any translation must stay current, and two viewers in the same language must never see different renderings.

**Problem 4 — Search must work across languages, with any embedding model.**
*Core challenge:* adopters can swap the embedding model, so we can't rely on it understanding Hindi or Kannada.
A Hindi query has to find an English-written profile and the reverse, both by meaning (vectors) and by keyword.

**Problem 5 — Notifications must reach users in their language.**
*Core challenge:* the email language is the recipient's, not the sender's, and SMS/WhatsApp templates exist in English only.

**Problem 6 — Proper nouns must not be translated.**
*Core challenge:* names, institutions and addresses must stay as entered; a "translated" name is wrong and can be offensive.

> **Note on scale of the free-text problem:** blue_dot's 27 free-text fields break down as 7 proper nouns (name, phone, hiring manager details, employer name, ITI institute), **16 that name a job role or qualification** (`nameOfJobRolesInterestedIn`, `role`, `itiTradeOther`, `certificationDetails`, and every other `*Other` field), and 4 prose fields that only the other party in an interaction sees. The free text that matters for discovery is mostly a limited set of terms, not open-ended prose. That observation drives the design.

---

## 3. Key Design Problems

| Problem | Design direction |
|---|---|
| P1 Preference | Store `preferred_language` on the user record; the browser setting is used only before login (§4.2). |
| P2 Schema text | Per-language locale files beside `network.json`, generated by the schema plugin and reviewed by people (§4.3). |
| P3 User content | Store **codes, not text**. Turn role and qualification fields into **vocabularies with verified translations**; leave proper nouns and true prose verbatim. No machine translation of user content in v1 (§4.4–§4.6). |
| P4 Search | Embed and match on **English labels** of codes; map a query in any language onto codes through the vocabulary aliases (§4.7). |
| P5 Notifications | Send the recipient's locale and translated values to NS; fall back to English templates for SMS/WhatsApp (§4.8). |
| P6 Proper nouns | A `verbatim` field mode that is never translated, with an "original" marker (§4.4). |

---

## 4. Design

### 4.1 Why vocabularies and not machine translation

The first design considered was the common one: machine-translate every free-text field when a profile is saved, store a translation per language, and show it by default. It fails for Signals in three ways:

- **Source-language detection is unreliable on our input.** Fields are short ("ITI", "Driver"), mixed-script and often romanized ("bijli ka kaam"). A wrong guess produces a confidently wrong translation.
- **Translations go stale on every edit** and need a queue, retries, a "translating…" state and an inference service (with GPU) to run. That operational load conflicts with having no ops support.
- **Quality cannot be verified.** Nobody reviews the Kannada rendering of each profile, yet every viewer reads it.

Labour-market platforms solve this with **controlled vocabularies** instead:

- **ESCO** (European Commission) lists about 3,039 occupations and 13,900 skills in **28 languages**. Every concept has exactly one preferred label per language (mandatory in all languages), alternative labels, and *hidden terms*: misspellings and outdated words used only for search, which redirect to the preferred label. The 2016 EURES Regulation requires EU member states to exchange job vacancies coded in ESCO, **specifically so matching works across languages**. ESCO uses a machine-learning model only to *propose* mappings; experts validate them.
- **LinkedIn** maps 60M+ free-text job titles onto 25,000+ standardized titles. Its skills taxonomy has about 39,000 skills in 26 languages with 374,000+ aliases, extended monthly.
- **O\*NET** (US) keeps alternate reported titles per occupation code.
- **NCO-2015 (India)** is aligned with ISCO-08, as ESCO is. The National Career Service portal uses it to standardize what jobseekers and employers enter, across 3,500+ job roles. We found no official Indian-language labels for NCO, so we produce and verify those ourselves.
- **The counter-evidence also supports this approach:** Google's Cloud Talent Solution documents that jobs are searchable when queried *in the same language*. In the TalentCLEF research benchmark, ML-only job-title matching drops sharply outside English.

So user content is handled by **making it codes wherever possible**. A code's label is translated once, verified once, and shown identically to everyone.

> **Note on fit across networks:** the approach fits blue_dot (jobs) and yellow_dot (tutoring) strongly; yellow_dot's discovery already runs on choice fields. purple_dot (disability services) fits moderately: its discoverable `looking_for_details` / `service_details` are prose, and it needs a hand-built services vocabulary. orange_dot (practitioner listings) fits least, because the listing description *is* the content. Those prose fields are shown verbatim in v1. Machine translation remains a possible later opt-in per network (planned, not designed).

### 4.2 Language preference

The user's language is stored on their account as `preferred_language`.
- It's set from the language dropdown, and returned at login, so the choice follows the user to any device.
- Before login, the browser language is used, falling back to English.
- Notifications read the **recipient's** preference (§4.8).

A network declares which languages it supports:

```json
"languages": { "default": "en", "supported": ["en", "hi", "mr", "kn", "te", "or"] }
```

A deployment can narrow this list but not extend it. If a user's stored language is later dropped by a deployment, they see English. That is not treated as an error.

### 4.3 Translating the schema

Every translatable string in `network.json` gets a translation in a per-language locale file next to it:
- field titles, descriptions and placeholders;
- enum labels and section titles;
- action and status labels;
- dashboard bucket names.

```
examples/schemas/blue_dot/
  network.json                    the contract (English, as today)
  locales/en.json … or.json       one file per language
  vocabularies/job_role.json      concepts + translations (§4.5)
```

Notification templates per language (§4.8) live in each network's `ns-catalogue.json` in bluedots-allusecase-schemas, as the notification cutover already set up.

**The files mirror `network.json`'s nesting rather than using flat paths.** Enum values like `"Polytechnic / Diploma"` make flat keys unreadable, and reviewers need to read these files easily.

**Who produces translations.** The `schema-from-sheet` plugin, which already turns the schema workbook into `network.json`, is extended to write the locale files.
- It machine-fills missing translations, using each string's context (a section title is translated differently from an option).
- It lists those entries as *pending review*. People correct them in the pull request.

**The CI gate:**

| Check | PR into `feature` | Promotion to `main` |
|---|---|---|
| Every string has a translation in every supported language | blocks | blocks |
| Locale entry whose source field no longer exists | blocks | blocks |
| Machine translations still pending review | warns | **blocks** |

The pending-review gate keeps unreviewed machine translations out of production while letting development continue.

The UI applies the translation in one step after it loads a schema. Labels are replaced, but **stored option values are not**, so forms keep submitting the same codes as today and nothing downstream changes.

### 4.4 Field modes: what gets translated and how

Each field has a mode, declared in the schema as `"x-i18n"` (next to the existing `vectorize` and `private` markers):

```
┌──────────────┬──────────────────────────────┬───────────────────────────────────┐
│ mode         │ stored in the database       │ what a viewer in language L sees  │
├──────────────┼──────────────────────────────┼───────────────────────────────────┤
│ enum         │ the option value (code)      │ the option's label in L           │
│ vocabulary   │ concept ID, or text as typed │ the concept's verified label in L │
│              │ when no concept matched      │ (or the text, marked "original")  │
│ verbatim     │ text as typed                │ text as typed, marked "original"  │
│              │                              │ if its script differs from L      │
│ translate    │ (planned, not in v1)         │                                   │
└──────────────┴──────────────────────────────┴───────────────────────────────────┘
```

**Existing networks keep working without annotation.** A choice field is `enum` and any other text is `verbatim`. Proper nouns (P6) are `verbatim`.

**Why it satisfies "every viewer sees the same thing" (P3) by construction:** what a viewer sees is a pure function of the item version, the committed locale and vocabulary files, and the viewer's language. Nothing is generated per request, so two Hindi viewers cannot see different renderings.

**What the product owner will see on a card:**

```
  Profile card, viewer language = Hindi
  ┌──────────────────────────────────────────────┐
  │ Ramesh Kumar                     (original)  │  ← verbatim name, Latin script
  │ नौकरी की भूमिका:  बिजली मिस्त्री                    │  ← field title + vocabulary label
  │ शिक्षा श्रेणी:     आईटीआई                         │  ← field title + enum label
  │ संस्थान:         Govt ITI Dharwad (original)   │  ← verbatim institution
  └──────────────────────────────────────────────┘
```

### 4.5 Vocabularies

A vocabulary file holds concepts, following the ESCO structure:

```jsonc
{
  "id": "job_role",
  "version": "1.0",
  "concepts": {
    "job_role:electrician": {
      "status": "active",                                      // or "deprecated" + "replaced_by"
      "exact_match": ["nco-2015:7411.0100", "isco-08:7411"],   // links to official classifications
      "labels":  { "en": "Electrician", "hi": "बिजली मिस्त्री", "kn": "ವಿದ್ಯುತ್ ಕೆಲಸಗಾರ" /* … all six */ },
      "aliases": { "en": ["wireman"], "hi": ["इलेक्ट्रीशियन"], "hi-Latn": ["bijli mistri", "bijli wala"] },
      "hidden":  { "en": ["electrision"] }                     // misspellings: search only, never shown
    }
  }
}
```

The decisions and the reasons for them:

- **We own the concept IDs and link them to NCO-2015 / ISCO-08** rather than using NCO codes directly. NCO doesn't cover every informal role ("delivery partner", "helper"), and owning the IDs means a renumbering of NCO never touches stored data. The links still give us a crosswalk to ESCO and the national classification.
- **Concepts are never deleted,** only deprecated with a replacement, so every stored code always resolves.
- **Aliases are kept per language and per script.** `hi-Latn` holds Hindi typed in Latin letters. This is how romanized input works without a transliteration model.
- **Every label must exist in every supported language,** enforced by the same CI gate as §4.3.

**The form experience.** A vocabulary field becomes a type-ahead box:
1. The user types in any language or script ("bijli", "इलेक्ट्री", "wireman").
2. Matches are shown in the user's own language.
3. The last option is always **"use what I typed"**, so nobody is blocked by a missing term.

The widget builds on the existing `x-reference-source` autocomplete (used today for college lists).

**Stored data keeps its current shape.** A vocabulary field remains a plain text field holding either:
- a concept ID (`job_role:electrician`), or
- the user's own text when they chose "use what I typed".

**Why that matters:** the aggregator, the voice agent and existing search filters keep working unchanged, and every existing profile is already valid. Writes are checked: a value that looks like a concept ID must name a real concept.

**Paths with no form** (aggregator bulk-create, the voice agent) get **automatic mapping on save:**
- Text that exactly matches the aliases of exactly one concept is stored as that concept.
- Anything ambiguous or unknown is stored as typed.

This needs no change to those integrations.

### 4.6 Terms not in the vocabulary

A user will sometimes type a role the vocabulary doesn't have. That text is:
- **stored and shown as typed,** marked "original" for viewers in other languages;
- **searchable by keyword** (§4.7);
- **counted** in a table of unmatched terms. The table holds the term and how often it appears, with **no link to any user or profile**, so the export can't reveal who typed what.

**Curation is a periodic batch, never per request:**

```
 unmatched terms ──export──▶ plugin proposes ──▶ person approves ──▶ deploy ──▶ re-mapping job
 (count ≥ N)                 • alias of an        vocabulary PR      new         moves matching
                               existing concept   (CI checks all                 profiles onto
                             • new concept with   six labels)                    the concept
                               six labels
                             • reject as noise
```

**If nobody curates,** the system degrades gracefully: terms stay as typed and searchable. Nothing breaks and nobody is paged. **Curation cadence and ownership is a product decision** (§4.11).

> **Note on enum + "Other" pairs:** blue_dot pairs a choice field with an "Other" free-text field (`itiTrade` + `itiTradeOther`). In v1 only the "Other" field is bound to a vocabulary. Merging each pair into one vocabulary field is a cleaner form but a schema change for product to decide (planned).

### 4.7 Search and relevance

**Embeddings are built from English labels.** When signals-search embeds a profile:
- each choice value is replaced with its English label;
- each concept ID is replaced with its English label;
- verbatim text is used as typed.

A Kannada-speaking electrician and a Hindi-speaking electrician therefore both embed as "Electrician". **Any embedding model works, including English-only ones** (P4).

**Queries are mapped, not translated.** A typed query is run through the same alias matcher as the form:
- "ITI बिजली मिस्त्री" is recognized as the option `ITI` plus the concept `job_role:electrician`;
- the vector query is rebuilt from their English labels;
- the keyword filter matches those codes exactly;
- anything not recognized falls back to today's keyword match on verbatim fields.

This is ESCO's hidden-term redirect applied to search. No translation service sits in the query path, so search latency doesn't change.

```
 query "bijli mistri ITI"
        │
        ▼
 alias matcher (all languages + scripts)
        │                         │
  matched: job_role:electrician   unmatched tokens: none
           enum ITI
        │                         │
        ▼                         ▼
 vector: embed("Electrician ITI")  keyword: field = code (exact)
        │                         │
        └──────────┬──────────────┘
                   ▼
        ranked, filtered results
```

**Keeping vectors current.** If an English label is corrected, every profile using it must be re-embedded. signals-search records a *label version* per indexed item, and its existing background sweep re-indexes anything indexed under an older version. This is the same mechanism it already uses for embedding-model changes.

**One-off cost:** switching to label-based embedding re-embeds the whole corpus once at rollout.

The alias matcher exists in both Signals (form type-ahead) and signals-search (queries). **Both test against one shared fixture file** so they can't drift apart.

**Known v1 limitations,** stated plainly for product:
- Verbatim prose (orange descriptions, purple service details) and unmatched terms are embedded in their original language. With an English-only model, a Hindi description matches English queries poorly.
- Public proper nouns (employer and organisation names) match only when typed in the same script.

### 4.8 Notifications

Email copy is moving into notification-service templates, which are already keyed by language and fall back along a locale chain to the deployment default. Signals:
- sends the **recipient's** language;
- translates label values (role, status) into that language before sending;
- also sends an **English set of the same values** (`fallback_variables`).

NS uses the English set whenever it falls back to an English template. This avoids a mixed message such as an English SMS containing a Devanagari job title, which would also force the SMS into Unicode encoding at 70 characters per segment.

**Native by channel:**

| Channel | v1 language | Why |
|---|---|---|
| In-app | native | §4.3–§4.5 |
| Email | native | per-language NS templates seeded from `ns-catalogue.json` |
| SMS | English | DLT templates (India's mandatory SMS pre-registration) won't be registered per language |
| WhatsApp | English | treated the same as SMS for now |
| Login OTP (Keycloak) | Keycloak's UI language | no Signals account may exist yet at login |

> **Note on correcting notification copy:** the catalogue file seeds only templates that don't exist yet. A new language arrives from git; a *correction* to an existing translation goes through the NS admin API. This matches the existing notification design.

### 4.9 Migrating existing data

A one-time job maps existing free-text values in vocabulary fields onto concepts. **Only exact alias matches to a single concept are applied.**
- Fuzzy guesses are never applied automatically. Everything else stays as typed and enters the unmatched-terms list for curation.
- The job writes new item versions through a system path that **does not send "profile updated" notifications**, so users aren't spammed during migration. The re-mapping job after curation (§4.6) uses the same path.

### 4.10 Rollout

| Phase | What users get | Depends on |
|---|---|---|
| **P1 Preference and labels** | Language stored on the account; app and all schema labels in six languages | — |
| **P2 Notifications** | Emails in the recipient's language | notification-service cutover |
| **P3 Vocabularies** | Type-ahead role/qualification fields; other users' roles shown in the viewer's language | P1 |
| **P4 Search** | Search in any language finds profiles in any language | P3 |
| **P5 Migration and curation** | Existing profiles mapped; unmatched terms curated in batches | P3 |

P1 and P2 can run in parallel; P4 and P5 can run in parallel after P3.

**Content work runs alongside the build:** the blue_dot locale files, and the `job_role` vocabulary seeded from NCO-2015 with verified labels in five Indian languages.

### 4.11 Open questions for product

1. **Translation reviewers.** Who reviews translations in Hindi, Marathi, Kannada, Telugu and Odia? Production promotion is blocked until machine translations are reviewed (§4.3).
2. **Curation owner and cadence.** Who curates unmatched terms, and how often (§4.6)?
3. **Other networks' vocabularies.** What does purple_dot need (services) and orange_dot (product categories), and who defines them (§4.1)?
4. **Discoverable prose.** Should purple and orange prose fields become structured or vocabulary fields (preferred), or should we plan the machine-translation mode (§4.1)?
5. **Enum + "Other" pairs.** Should these merge into single vocabulary fields (§4.6)?

---

## 5. Data Model

All columns snake_case.

### `user` (new column)

| Column | Type | Description |
|---|---|---|
| `preferred_language` | text, nullable | _BCP-47 code from the network's `languages.supported`. Null means browser language, then `en`._ |

### `item_search` (signals-search read model, new column)

| Column | Type | Description |
|---|---|---|
| `label_version` | text | _Digest of the network's `en` locale file plus vocabulary files at index time. The sweep re-indexes rows whose value differs from the current digest. DDL owned by Signals-DPG, mirrored in signals-search._ |

### `vocabulary_unmatched` (new)

| Column | Type | Description |
|---|---|---|
| `vocabulary_id` | text, PK part | _e.g. `job_role`_ |
| `normalized_term` | text, PK part | _NFC, lowercased, punctuation stripped, whitespace collapsed_ |
| `sample_raw` | text | _one example of the raw input_ |
| `script` | text | _detected Unicode script, e.g. `Deva`, `Latn`_ |
| `occurrence_count` | integer | _incremented on each write carrying the term_ |
| `first_seen` / `last_seen` | timestamptz | |
| `status` | text | _`open` / `mapped` / `rejected`_ |

**No item or user identifiers, by design** (§4.6). A failure to update this table never fails the item write; it is logged and counted.

### `items.item_state` (no schema change)

Vocabulary fields keep their existing `string` or `string[]` type. The value is a concept ID when it matches `^<vocabulary>:[a-z0-9_]+$`; otherwise it's an unmatched term.

### Configuration files (not database tables)

| File | Key content |
|---|---|
| `network.json` | new `languages` block; per-field `x-i18n` and `x-vocabulary` markers |
| `locales/<lang>.json` | nested translations mirroring `network.json`; `_review.pending` list |
| `vocabularies/<id>.json` | concepts: `status`, `exact_match`, `labels`, `aliases`, `hidden`, `replaced_by` |
| `ns-catalogue.json` | notification templates, one entry per language |

---

## 6. API Spec

### Signals-DPG — user

#### `PATCH /api/v1/user/me`
Request:
```jsonc
{ "preferred_language": "hi" }   // must be in the network's languages.supported; null clears it
```
Responses: `200 { user }`, `400 { error: "VALIDATION_ERROR", message }`.

### Signals-DPG — network configuration (read-only, ETag-cached)

#### `GET /api/v1/network/locales/:lang`
Returns the locale file for `lang`. Responses: `200 { …locale file… }`, `404 { error: "LANGUAGE_NOT_SUPPORTED" }`.

#### `GET /api/v1/network/vocabularies/:id?lang=hi`
Returns `{ id, version, concepts: { "<concept_id>": { label, status } } }`. Aliases are not included. Responses: `200`, `404 { error: "VOCABULARY_NOT_FOUND" }`.

#### `GET /api/v1/network/vocabularies/:id/suggest?q=bijli&lang=hi`
Response `200`:
```jsonc
{
  "results": [
    {
      "id": "job_role:electrician",
      "label": "बिजली मिस्त्री",     // in the requested language
      "matched": "bijli mistri"       // the alias that matched, when it differs from the label
    }
  ]
}
```
Validation:
- `q` is required, 1–100 characters.
- Ranking is exact, then prefix, then trigram similarity, with ties broken by ID. The same query always returns the same order.

### Signals-DPG — items (existing endpoints, extended)

#### Item read endpoints, with `?lang=` or `Accept-Language`
The response gains an optional `display` object:
```jsonc
{
  "item_state": { "educationCategory": "ITI", "role": "job_role:electrician", "name": "Ramesh Kumar" },
  "display":    { "educationCategory": "आईटीआई", "role": "बिजली मिस्त्री" }   // enum + vocabulary fields only
}
```
Validation:
- `item_state` is unchanged in every case.
- An unsupported language falls back to `en`.

#### Item create and update (existing)
Validation added:
- A value matching the concept-ID pattern must name an existing concept, otherwise `400 { error: "VALIDATION_ERROR", message }` naming the field path.
- Free text that exactly matches the aliases of exactly one concept is stored as that concept ID.

### signals-search

#### `POST /v1/search` (existing, extended)
- `message.intent.display_lang` (optional): adds `display` to each result. It is inside `intent`, so the cache key covers it.
- Free text in `intent` is normalized through the alias matcher before embedding and narrowing (§4.7).

### notification-service

#### `POST /v1/notify` (existing, extended)
```jsonc
{
  "event_type": "action.job_application.inbound_request",
  "domain": "job_provider",
  "locale": "hi",                                         // the recipient's preferred_language
  "variables":          { "role": "बिजली मिस्त्री" },        // in the requested locale
  "fallback_variables": { "role": "Electrician" }         // en; used when the chosen template is en
}
```
Validation:
- `fallback_variables` is optional. Its keys must be a subset of `variables`.
- When it's absent and NS falls back to an `en` template, NS renders with `variables` and increments a metric.

---

## 7. Summary

Signals becomes native in six languages by **storing codes instead of text** and **translating each code once, with verification**, rather than machine-translating every profile.

- **Schema text:** reviewed per-language locale files, gated in CI.
- **User content:** the fields that matter for discovery (roles, trades, qualifications) become vocabularies modelled on ESCO and linked to India's NCO-2015. Users pick from a type-ahead in any language or script, and every viewer sees a verified label in their own language. Names and true prose stay as typed, marked "original".
- **Search:** works across languages with any embedding model, because vectors and filters run on codes and their English labels, and queries are mapped onto codes rather than translated.
- **Notifications:** follow the recipient's language. SMS and WhatsApp stay English.

**What this avoids:**
- an inference service and translation queue to operate;
- stale or unverifiable translations;
- any dependence on a multilingual embedding model.

**What it costs:**
- curating vocabularies;
- reviewing translations in five languages;
- a one-time re-embedding of the search corpus.

**Accepted v1 limitations:**
- discoverable prose in purple_dot and orange_dot is shown as typed;
- public names match only within the same script.

Delivery is five phases (§4.10). Preference and labels, and notifications, can start immediately. **The open product decisions in §4.11 should be settled before P3**; reviewer availability is the most pressing, because it gates production.

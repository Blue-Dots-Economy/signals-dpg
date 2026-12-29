# Multilingual Signals — Design

**Date:** 2026-10-26
**Status:** Draft, reviewed 2026-10-27 (channel contract added); re-checked against `feature` 2026-12-29 (§18)
**Companions:** product brief and technical solution in the "Multilingual Signals" Google Doc (two tabs)
**Repos touched:** Signals-DPG (primary), signals-search, notification-service, keycloak-otp-authenticator, bluedots-schemas, bluedots-schema-tools plugin (`schema-from-sheet`)

## 1. Problem

Signals is localized only at the app-shell level: i18next UI strings bundled at build time (`apps/ui/src/i18n`, `en`/`hi`/`kn`), with the language held in the browser. Everything else a user reads is English:

1. **Schema/config text** — `network.json` titles, descriptions, placeholders, enum labels, form section titles, card and status labels. This is most of what a Signals screen shows.
2. **User-entered data** — profile fields others discover on the map and list views.
3. **Notifications** — email copy and the values substituted into it.

Product wants a native experience in **Hindi, Marathi, Kannada, Telugu, Odia and English (default)**, with discovery and search working across languages.

## 2. Requirements

| # | Requirement |
|---|---|
| R1 | Supported languages: `hi`, `mr`, `kn`, `te`, `or`, `en` (default). |
| R2 | A user's language preference persists across sessions and devices. |
| R3 | The rendering of an item in language L is identical for every viewer in L (User A and User C see User B's profile in Hindi identically). |
| R4 | The experience is native in the user's language across the app. |
| R5 | The embedding model is pluggable per deployment; the design must not assume it is multilingual (BGE-M3 is one option). |
| R6 | Proper nouns (names, addresses) are not translated. |
| R7 | Profiles keep changing; the localized view always reflects the latest item version. |
| R8 | No per-request manual (ops) work. |
| R9 | Storage and the read/write API serve **any channel in any language** (Signals UI, aggregator portal, bulk upload, voice agent, notifications, future channels). Adding a channel or language later needs no change to stored data. |

## 3. Key decision: vocabularies, not machine translation

The obvious design — machine-translate every free-text field on write and store a translation per language — was explored and rejected. Source-language detection on short, mixed-script, romanized input ("bijli ka kaam", "ITI") is unreliable, translations go stale on every profile edit, and output quality cannot be verified per profile.

A field inventory showed most free text is not really free. Across the example networks:

| Network | Enum fields | Free-text fields | Other |
|---|---|---|---|
| blue_dot | 23 | 27 | 12 |
| purple_dot | 11 | 9 | 9 |
| yellow_dot | 11 | 9 | 6 |
| orange_dot | 4 | 4 | 6 |

blue_dot's 27 free-text fields split into 7 proper nouns/identifiers (`name`, `phone`, `hiringManager*`, `jobProviderName`, `itiInstitute`), **16 vocabulary-shaped fields** (job roles and every `*Other` qualification escape hatch: `nameOfJobRolesInterestedIn`, `nameOfLastRoleHeld`, `role`, `itiTradeOther`, `certificationDetails`, `minQualification*`, …) and 4 prose fields that are not discoverable (event `remark`s, `message_to_candidate`).

So the design uses **controlled vocabularies with verified translations**, the approach used in labour-market platforms:

- **ESCO** (European Commission) — about 3,039 occupations and 13,900 skills in 28 languages. Each concept has exactly one preferred label per language (mandatory in all languages), any number of alternative labels, and *hidden terms* (misspellings and outdated terms used only for search, which redirect to the preferred label). The 2016 EURES Regulation requires member states to exchange vacancies coded in ESCO so matching works across languages; Europass profiles use ESCO terms. ESCO uses a multilingual model to *propose* mappings that experts then validate.
- **LinkedIn** — 25,000+ standardized titles that ML maps 60M+ free-text titles onto; a skills taxonomy of about 39,000 skills in 26 languages with 374,000+ aliases, extended monthly.
- **O\*NET** — a "Sample of Reported Titles" table of alternate titles per occupation code.
- **NCO-2015 (India)** — aligned with ISCO-08 (as ESCO is). The National Career Service portal uses it to standardize jobseekers' preferred occupations and employers' postings, covering 3,500+ job roles. Official labels in Indian languages were not found, so we produce and verify those ourselves.
- **Counter-evidence for machine translation:** Google Cloud Talent Solution documents that jobs are searchable when queried *in the same language*. In the TalentCLEF benchmark, ML-only job-title matching drops sharply outside English (MAP 0.51 English vs 0.32 German).

Sources: [ESCO terms](https://esco.ec.europa.eu/it/node/200), [ESCO use cases](https://esco.ec.europa.eu/nb/node/20), [ESCO (Wikipedia)](https://en.wikipedia.org/wiki/European_Skills,_Competences,_Qualifications_and_Occupations), [LinkedIn titles](https://business.linkedin.com/talent-solutions/cx/18/09/insights-resources/corp/our-data), [LinkedIn skills graph](https://engineering.linkedin.com/blog/2022/building-linkedin-s-skills-graph-to-power-a-skills-first-world), [O\*NET reported titles](https://www.onetcenter.org/dictionary/28.2/oracle/sample_of_reported_titles.html), [NCO-2015](https://dge.gov.in/nco-2015), [NCS newsletter Apr 2022](https://dge.gov.in/dge/sites/default/files/2022-10/NCS-E-Newsletter_Apr-2022.pdf), [Google CTS language support](https://docs.cloud.google.com/talent-solution/docs/language-support), [TalentCLEF paper](https://ceur-ws.org/Vol-4038/paper_369.pdf).

### Fit across networks

| Network | Fit | Reason |
|---|---|---|
| blue_dot | Strong | Roles/qualifications map onto a vocabulary; NCO-2015 is a ready backbone. |
| yellow_dot | Strong | Discovery runs on enums; free text is names, IDs and non-discoverable connect messages. |
| purple_dot | Medium | Enum-heavy, but `looking_for_details`/`service_details` are discoverable prose; needs a hand-built services vocabulary; `service_cities` should become place codes. |
| orange_dot | Weakest | `product_name`/`description` *are* the listing; a category vocabulary helps, but descriptions stay verbatim in v1. |

## 4. Field modes

Every schema field has an i18n mode, declared as `"x-i18n"` beside `vectorize` and `private`:

| Mode | Stored in `item_state` | Shown to a viewer in language L | Default for |
|---|---|---|---|
| `enum` | enum value (today's English string, acting as the code) | label from locale file L | any field with `enum` |
| `vocabulary` | concept ID (`job_role:electrician`) or an unmatched term (§8) | concept's verified label in L | must be declared, with `"x-vocabulary": "<id>"` |
| `verbatim` | text as entered | text as entered, with an "original" marker when its script differs from L | any other free-text string |
| `translate` | reserved, **not built in v1** | — | — |

Unannotated networks keep working: enums are `enum`, other strings are `verbatim`.

Proper nouns (R6) are `verbatim`. Administrative place names should move to Local Government Directory (LGD) codes with official local-language names — a later schema change, not part of this design.

**Discoverable prose in purple and orange is `verbatim` in v1.** Converting such fields to structured or vocabulary fields is the preferred direction for product; `translate` (machine translation) is a possible later per-network opt-in.

## 5. Configuration artifacts

All live beside `network.json`. Signals-DPG `examples/schemas/` is the source of truth; automation copies them into the ConfigMap.

```
examples/schemas/blue_dot/
  network.json
  locales/{en,hi,mr,kn,te,or}.json
  vocabularies/job_role.json
```

`ns-catalogue.json` (notification templates, now with per-locale rows, §10) stays where Plan F2 put it: per network directory in bluedots-schemas.

### 5.1 Language declaration

```json
"languages": { "default": "en", "supported": ["en", "hi", "mr", "kn", "te", "or"] }
```

A deployment may narrow this list (`VITE_ENABLED_LANGUAGES` becomes the narrowing) but cannot extend it.

### 5.2 Locale files

Nested to mirror `network.json`, because enum values such as `"Polytechnic / Diploma"` make flat JSON paths unreadable:

```json
{
  "network": { "display_name": "…", "description": "…" },
  "schemas": {
    "profile_1.0": {
      "title": "नौकरी चाहने वाले की प्रोफ़ाइल",
      "sections": { "Personal Details": "व्यक्तिगत विवरण" },
      "properties": {
        "educationCategory": {
          "title": "शिक्षा श्रेणी",
          "description": "अपनी शिक्षा श्रेणी चुनें",
          "placeholder": "…",
          "enum": { "ITI": "आईटीआई", "Polytechnic / Diploma": "पॉलिटेक्निक / डिप्लोमा" }
        }
      }
    }
  },
  "actions": { "<action_type>": { "label": "…", "statuses": { "<status>": "…" } } },
  "card": { "status_rules": { "<rule>": "…" } },
  "dashboard_buckets": { "<bucket>": "…" },
  "_review": { "pending": ["schemas.profile_1.0.properties.educationCategory.description"] }
}
```

`en.json` is generated from `network.json`'s own English strings, so English goes through the same lookup as every other language.

### 5.3 Vocabulary files

Modelled on ESCO:

```json
{
  "id": "job_role",
  "version": "1.0",
  "concepts": {
    "job_role:electrician": {
      "status": "active",
      "exact_match": ["nco-2015:7411.0100", "isco-08:7411"],
      "labels":  { "en": "Electrician", "hi": "बिजली मिस्त्री", "mr": "…", "kn": "ವಿದ್ಯುತ್ ಕೆಲಸಗಾರ", "te": "…", "or": "…" },
      "aliases": { "en": ["wireman", "electrical fitter"], "hi": ["इलेक्ट्रीशियन"], "hi-Latn": ["bijli mistri", "bijli wala"] },
      "hidden":  { "en": ["electrision", "electrican"] }
    }
  },
  "_review": { "pending": [] }
}
```

- **IDs are ours and stable** (`^<vocabulary>:[a-z0-9_]+$`), mapped to NCO-2015/ISCO-08 through `exact_match`. NCO does not cover every informal role, and owning the IDs means NCO renumbering never affects us.
- **Concepts are never deleted.** They become `"status": "deprecated", "replaced_by": "<id>"`.
- Romanized aliases use script-tagged keys (`hi-Latn`, `kn-Latn`, …).
- `labels` is required in every supported language; `aliases` and `hidden` are optional.

### 5.4 App UI strings

The existing `apps/ui/src/i18n/locales/*.json`, adding `mr`, `te` and `or`.

### 5.5 Generation and review

The `schema-from-sheet` plugin is extended to write the locale files and vocabularies from the schema workbook. Missing translations are machine-filled (the plugin is LLM-based, which uses field context — a section title vs an enum value) and listed under `_review.pending`. People review them in the PR.

### 5.6 CI checks (Signals-DPG)

| Check | PR into `feature` | Promotion to `main` |
|---|---|---|
| Every translatable string and every concept has a label in every supported language | fail | fail |
| Orphaned locale keys (source field gone) | fail | fail |
| Concept ID pattern; `replaced_by` points to an active concept | fail | fail |
| Alias collides across concepts (makes automatic mapping ambiguous) | warn | warn |
| `_review.pending` not empty | warn | **fail** |

## 6. Storage

### 6.1 User preference

- Nullable `users.preferred_language` (Drizzle migration, with a `COMMENT ON`; see `.claude/rules/table-design.md`). It belongs to the account, not to `contact`.
- Set via `PATCH /api/v1/users/{user_id}`, validated against `languages.supported`, and returned by `GET /api/v1/users/{user_id}` and `GET /api/v1/auth/me`.
  - `PatchAccountBody` is strict and accepts only `age` or `domains` today, so the field must be added.
  - `If-Match` is required, so the UI needs the account's current ETag before writing.
- **Child sessions** (a child using the guardian's sign-in) cannot call this route. Until §15 Q9 is answered, a child session keeps its language in the browser and never changes the guardian's.
- A stored value that a deployment no longer supports is treated as `en`.

**Language resolution** (API and UI, highest first):
1. explicit per-request language (`?lang=`, or a channel's session language such as a voice call's current language);
2. `users.preferred_language`;
3. `Accept-Language` / browser language;
4. `en`.

- The language is chosen per request, so a session-only override (e.g. a mid-call voice switch) needs no server state and never writes the account.
- The UI switcher, used while signed in, writes `preferred_language`.
- On first sign-in with a null preference, the UI writes its current language.
- Today the UI detector order is `querystring → localStorage → navigator` (`apps/ui/src/i18n/index.ts`). P1 inserts the account step; `localStorage` remains for signed-out use only.

### 6.2 Vocabulary values

Field types do not change: a vocabulary field stays `"type": "string"` (or an array of strings). A value is:

- a **concept ID** when it matches `^<vocabulary>:[a-z0-9_]+$`, or
- an **unmatched term** otherwise, stored as entered.

On write, a value that matches the concept-ID pattern must name a concept in that vocabulary, otherwise `400 VALIDATION_ERROR` (with the field path).

Existing consumers (aggregator, voice agent, search filters) keep seeing strings, and existing free-text data is already valid as unmatched terms.

## 7. API and rendering

### 7.0 Channel contract

Every channel uses the same rules (R9):

| Concern | Contract |
|---|---|
| Storage | `item_state` holds enum codes, concept IDs, unmatched terms and verbatim text. No per-language copies. |
| Read | The caller names a language per request and asks for `include=display`; the response adds `display`; `item_state` is unchanged. |
| Write | Codes or concept IDs. For vocabulary fields, a label or alias in any supported language or script is mapped when unique (§8.3). |
| Events | `item.*` events and `/v1/notify` carry codes plus the recipient `locale`; consumers resolve labels via `packages/i18n` or the API. |

v1 converts the Signals UI and email. Other channels adopt later with no storage or API change (§17).

### 7.1 Label lookup

One lookup package, `packages/i18n`, used by the API and the UI:

- `label(kind, key, lang)` falls back through `lang`, then `en`, then the raw key.
- A missing label increments `i18n_missing_label_total{lang,kind}`.

### 7.2 API

- `item_state` is always codes and raw values.
- `GET /items` and `GET /items/{item_id}` accept `include=display`, following their existing `include=` convention. The language comes from §6.1. The response then adds a `display` object: labels resolved for `enum` and `vocabulary` fields only, e.g. `{"educationCategory": "आईटीआई", "role": "बिजली मिस्त्री"}`. Verbatim fields are omitted (their display value is the raw value). `display` never carries a masked or private value that the caller did not reveal.
- New read-only, ETag-cached endpoints. The paths are **proposed** (§15 Q10): they sit outside `/network`, whose item and action routes the Exchange will replace.
  - `GET /api/v1/locales/{lang}`
  - `GET /api/v1/vocabularies/{vocabulary_id}?lang=` — IDs and labels only
  - `GET /api/v1/vocabularies/{vocabulary_id}/suggest?q=&lang=` (§8)
- New routes follow the shared API standard, which CI checks.
- Aggregator-dpg and the voice agent use `display` rather than their own label lookup.

### 7.3 UI

- `localizeSchema(schema, bundle)` in `apps/ui/src/engine` runs after `resolveNetworkRefs`. It replaces `title`, `description`, `placeholder`, `enumNames` and section titles, and leaves `enum` values unchanged, so forms keep submitting codes.
- Cards, list rows and map markers resolve values through `packages/i18n`.
- **"Original" marker:** a verbatim value whose Unicode script differs from the viewer's language. Detected from Unicode ranges; deterministic, no model.

### 7.4 Federation

Labels come from the shared network contract, not from items. Every instance resolves the same code to the same label, and **no translations travel with items**. Instances must run compatible vocabulary versions; an unknown concept ID falls back to `en`, then the raw ID, and is counted.

R3 holds by construction: the display is a pure function of (item version, committed locale and vocabulary files, language).

## 8. Vocabulary input and unmatched terms

### 8.1 Matcher

An in-memory index, built at startup from the vocabulary files, holding every label, alias and hidden term in every language and script. Enum labels from the locale files are indexed too, so the same matcher serves search (§9).

- **Normalization:** Unicode NFC, lowercase, punctuation stripped, whitespace collapsed, zero-width joiner/non-joiner removed.
- **Ranking:** exact, then prefix, then trigram similarity; ties broken by concept ID.

A full NCO-sized vocabulary is well under 100k entries.

### 8.2 Suggest endpoint and widget

- `suggest` returns the concept ID, the label in `lang`, and the alias that matched.
- **RJSF widget for `x-i18n: vocabulary` fields:**
  - a combobox for single values, chips for arrays;
  - results show the label in the user's language, with the matched alias as secondary text when it differs;
  - the last option is always **"Use '<typed text>' as entered"**, which stores an unmatched term. Users are never blocked.
- **No transliteration model in v1.** Romanized input relies on curated `*-Latn` aliases.
- **Precedent:** this extends the existing `x-reference-source` autocomplete (`reference-autocomplete-widget.tsx`, #433), which also stores a plain string. Reference datasets such as `colleges-ka.json` hold proper nouns and stay `verbatim`; a vocabulary differs in storing a concept ID with verified labels per language.

### 8.3 Automatic mapping on write

- For paths with no widget (aggregator bulk-create, voice agent): a free-text value is stored as a concept ID **only** if its normalized form exactly matches the aliases of **exactly one** concept.
- Ambiguous matches and everything else are stored as entered.
- Deterministic; no caller changes.
- **Enum fields** still require the code in v1. The matcher already indexes enum labels in every language, so accepting a label later (bulk upload, voice) is a validation switch, not a data change.

### 8.4 Unmatched-term tracking

Each unmatched value emits an **event**, not a table row. The table rules (`.claude/rules/table-design.md` §1) send counts over time to the event pipeline.

| Event field | Notes |
|---|---|
| `vocabulary_id`, `normalized_term` | what is counted |
| `sample_raw` | the raw input |
| `script` | detected script |

- **No item, account or contact IDs**, so the counts cannot link a term to a person.
- Emitted on item write, in the same code path as automatic mapping.
- **A failed emit never fails the item write.** It is logged and counted.
- Counting, first and last seen, and the open / mapped / rejected decision live with the consumer. An approved vocabulary change (§8.5) is itself the record that a term was mapped.
- **Depends on** the outbox (#1024) and the event pipeline. Until both exist, P3 can ship without counting: unmatched terms are still stored, and a query over `items` can list them.

### 8.5 Curation (periodic batch, never per request)

1. A CLI command exports unmatched terms above a count threshold, from the event counts or, before those exist, from a query over `items`.
2. The plugin proposes, per term: an alias for an existing concept, a new concept (six labels machine-filled, marked pending), or rejection.
3. A person approves the vocabulary PR (§5.6 checks apply).
4. On deploy, a **re-mapping job** moves items whose unmatched values now match exactly one concept, through the system update path (§11).

**If nobody curates,** unmatched terms stay verbatim, show the "original" marker, and remain keyword-searchable. Nothing breaks and nothing pages anyone (consistent with the no-ops constraint).

**Out of scope, for product:** blue_dot's enum + `*Other` pairs (`itiTrade` + `itiTradeOther`) could collapse into single vocabulary fields. In v1 only the `*Other` fields are bound to vocabularies.

## 9. Search and vectors (signals-search)

### 9.1 Embedding text in English

`serializeItemText` (`src/ingest/serialize.ts`) resolves values before embedding:

- an enum value becomes its `en` label;
- a concept ID becomes the concept's `en` label;
- verbatim and unmatched values pass through unchanged.

`job_role:electrician` embeds as `nameOfJobRolesInterestedIn: Electrician` whatever the author's language or script, so any embedding model works (R5). signals-search loads the vocabulary and `en` locale files from the same config mount as `network.json`; turning an ID into its English label is a plain lookup.

### 9.2 Re-embedding on label change

- New `item_search.label_version` column: a digest of the network's `en` locale file plus its vocabulary files.
- The sweep re-indexes rows whose `label_version` differs from the current digest (the same mechanism as `model_version`).
- DDL is owned by Signals-DPG and mirrored in signals-search per the existing rule.
- **Rollout cost:** the serialization change alters every content hash, so the corpus is re-embedded once.

### 9.3 Query normalization (instead of query translation)

A free-text query is run through the §8.1 matcher: the **longest multi-word match** across all aliases and enum labels in all languages and scripts. "ITI बिजली मिस्त्री" yields enum value `ITI` and concept `job_role:electrician`, with no unmatched tokens.

- **Vector:** the query is rebuilt from English labels plus any unmatched tokens, then embedded. A Hindi query becomes an English vector.
- **Narrowing (#148):**
  - each matched term becomes a jsonb ID match on its vocabulary or enum fields (existing `eq` / `contains_any` binding);
  - each unmatched token stays an `ILIKE` on verbatim fields;
  - AND across terms, OR across fields, as today.

No machine translation, so query latency is unchanged.

**Matcher parity:** the matcher exists in both Signals-DPG and signals-search. Both test against one shared fixture file (input → expected concepts) in bluedots-schemas.

### 9.4 Results

- Structured filters are unchanged; the UI already sends codes.
- An optional `intent.display_lang` adds a `display` block (§7.2) for callers without a UI (e.g. voice via `/v1/search/flat`). It sits inside `intent` so `cacheKey()` covers it.
- `/v1/relevance` and the PII rules are unaffected.

### 9.5 Known v1 limitations

- Verbatim prose and unmatched terms are embedded in their original language. With an English-only model, cross-language matching on those fields is poor. The future `translate` mode addresses this.
- Public proper nouns (`jobProviderName`, `organisation_name`) match only when the query uses the same script. No transliteration in v1.

## 10. Notifications (notification-service)

Email copy is moving to NS template rows, so `messages.<lang>.properties` is **not** introduced. NS already supports languages: templates are keyed `(network, channel, template_key, locale)`, `/v1/notify` accepts `locale`, and `resolveTemplate` walks a locale chain ending at `NS_DEFAULT_LOCALE`.

1. **Per-locale templates** are rows seeded from `ns-catalogue.json`, which the plugin / `tools/ns-catalogue` generator extends with `hi`, `mr`, `kn`, `te` and `or` entries. The catalogue check (F2-8) is extended so every locale variant of a template has the same variable set.
2. **Signals sends the recipient's `preferred_language`** as `locale` (not the actor's). A recipient with no account (a guardian or named contact known only by `contact`) has no saved language: see §15 Q12. Until that is answered they get `en`.
3. **Signals translates label variables** (enum values, concept IDs) into the recipient's language with `packages/i18n` before sending. Verbatim values pass through.
4. **New `fallback_variables`** on `/v1/notify`: the same variables in `en`. When the chosen template's locale differs from the requested one, NS renders with `fallback_variables`. If they are absent, NS renders with `variables` (today's behaviour) and increments a metric. `/v1/notify` rejects unknown fields, so NS must be deployed before Signals sends this one. The field also joins the idempotency fingerprint.
5. **SMS and WhatsApp are English-only** (no per-language DLT or Meta templates). The locale chain falls back to `en`, rendered with `fallback_variables`. This is the documented exception to R4.
6. **Keycloak login OTP:** the plugin passes Keycloak's UI locale (`ui_locales` / `kc_locale`, set by the Signals language picker) as `locale`.
7. **Copy corrections** go through the NS admin API (the catalogue seeds absent rows only, per F1). New locales seed from git; corrected translations follow the admin and export flow.

## 11. Backfill

- A one-time job maps existing free-text values in vocabulary fields to concepts by exact normalized alias match, unique concept only. Fuzzy matches are never applied automatically.
- Writes use a **system update path** that creates a new item version **without sending the `item.updated` notification**. The re-mapping job (§8.5) reuses it.
- The system update path still publishes the item change that signals-search indexes; only the owner notification is skipped.
- **Verified profiles:** verification signs a hash of each field's value. Replacing "Electrician" with `job_role:electrician` changes that hash, so the field would show as changed and need checking again. Before the backfill or the re-mapping job touches a deployment with verification enabled, settle §15 Q11.
- Leftovers stay as unmatched terms and are counted (§8.4).

## 12. Error handling

| Condition | Behaviour |
|---|---|
| Missing label | fall back through `lang` → `en` → raw key; `i18n_missing_label_total` |
| Unknown concept ID (vocabulary version skew) | same fallback; counted |
| Invalid vocabulary or locale file | startup fails in Signals-DPG and signals-search (CI should catch it first) |
| Write with a non-existent concept ID | `400 VALIDATION_ERROR` naming the field path |
| Unmatched-term event fails to emit | item write succeeds; logged and counted |
| `preferred_language` no longer supported | treated as `en` |
| NS falls back to `en` without `fallback_variables` | render with `variables`; counted |

## 13. Testing

- **Unit:**
  - `packages/i18n` fallback chain;
  - `localizeSchema` snapshot tests across all four networks;
  - the matcher (normalization, longest multi-word match, ambiguity) against the shared fixture file, in both repos;
  - the automatic-mapping rule (one concept only).
- **Integration (Testcontainers / Fastify inject):**
  - concept validation and automatic mapping on write;
  - the `display` block;
  - the suggest endpoint;
  - unmatched-term counting, including the failure path;
  - signals-search: serialized text uses English labels; a Hindi and a romanized query normalize to the same embedding text as the English query (deterministic test embedder).
- **R3:** two different users with `hi` get byte-identical `display` blocks for the same item version.
- **bluedots-e2e journey:** a user sets `hi`, creates a profile via the vocabulary widget, a second `hi` user sees the identical card, Mailpit receives a Hindi email, and a Hindi search finds the profile.

## 14. Rollout

| Plan | Scope | Repos | Depends on |
|---|---|---|---|
| **P1 Preference and labels** | `preferred_language`; `mr`/`te`/`or` UI locales; `languages` block; locale files; `localizeSchema`; §5.6 CI; plugin writes locale files | Signals-DPG, plugin, schemas | — |
| **P2 Notifications** | §10 items 1–6 | Signals-DPG, NS, keycloak-otp-authenticator, schemas | P1 (`preferred_language`). The NS redesign it needed has merged |
| **P3 Vocabulary core** | `x-i18n`/vocabulary format; write validation and automatic mapping; suggest; widget; `display`; unmatched-term events (§8.4) | Signals-DPG | P1; counting also needs #1024 |
| **P4 Search** | §9 | signals-search, Signals-DPG (DDL), schemas | P3 |
| **P5 Backfill and curation** | §8.5, §11 | Signals-DPG, plugin | P3 |

P1 and P2 can run in parallel; P4 and P5 can run in parallel after P3.

**Content work (not code), in parallel:** blue_dot locale files, and the `job_role` vocabulary seeded from NCO-2015 with verified labels in five Indian languages.

## 15. Open questions

1. **Translation reviewers:** who reviews translations in the five Indian languages? Promotion to `main` is blocked until `_review.pending` is empty (§5.6).
2. **Vocabularies for other networks:** which vocabularies do purple_dot (services) and orange_dot (product categories) need, and who defines them?
3. **Structuring discoverable prose:** does product want to convert purple/orange discoverable prose into structured or vocabulary fields (preferred), or plan for the `translate` mode?
4. **Collapsing enum + `*Other` pairs** into single vocabulary fields (schema change, product decision).
5. **Aggregator registration forms** (`[org]/[slug]`, the QR target): reuse the Signals forms instead of a second copy? Separate issue; affects whether aggregator needs its own `localizeSchema`.
6. **Bulk upload** serves both full-profile import and bare-account creation for outbound voice campaigns. Split account-only vs profile import first; this decides where a `preferred_language` column lives and which cells need matcher mapping.
7. **Voice mid-call language switch:** persist to `preferred_language`, or session-only (optionally after a confirm prompt)?
8. **Voice STT/TTS per deployment:** support several call languages per deployment?
9. **Child sessions:** is the saved language the child's or the guardian's? A child's would need its own place, such as the child's row in `user_identities`.
10. **Paths for locale and vocabulary endpoints:** confirm `/api/v1/locales` and `/api/v1/vocabularies` (§7.2) with the API standard owners.
11. **Verified profiles and mapping:** when a typed value is mapped to a concept, does verification stay valid (treat both as the same value), or is the field checked again?
12. **Recipients without an account:** which language do guardians and named contacts get: English, the deployment's default, or the language of the person who added them?

## 16. Out of scope

- Machine translation of user content (`translate` mode).
- Transliteration models.
- LGD place codes.
- Per-language SMS/WhatsApp templates.
- An author-editable translation view.
- Channel adoption beyond the Signals UI and email (§17).

## 17. Channel adoption (not in v1)

Recorded for later design. None of these needs a change to §6 or §7.

| Channel | Current state (verified in code, 2026-10-27) | Adoption work | Open question |
|---|---|---|---|
| Aggregator public registration (`[org]/[slug]`, QR target) | Separate Next.js RJSF forms from the same schemas. `next-intl` switcher limited to `en,kn,hi` (`apps/web/src/i18n/config.ts` `SUPPORTED_LOCALES`). Choice kept only in the `NEXT_LOCALE` cookie. Hand-off to the Signals UI (`SignalsSignInCta.tsx`, `PublicRegistrationView.tsx`) passes no language. | Preferred: reuse the Signals forms. Interim: languages from the network's `languages` block; `?lang=` on hand-off; send `preferred_language` with onboard. | §15 Q5 |
| Aggregator dashboard | English `network.json` labels. | Request `display` in the coordinator's language. | — |
| Bulk upload (`apps/worker/src/jobs/bulk-row-process.ts`) | Enum cells must equal the code (Ajv `ENUM` row errors). Headers are field names (title headers are a TODO in `xlsx-template`). Templates English; XLSX "Allowed values" tab uses schema titles. No language column. | Matcher mapping before validation; optional `preferred_language` column; localized template labels. | §15 Q6 |
| Voice agent (ai-diffusion-dpg) | Raya STT/TTS language fixed per deployment (`stt_language`/`tts_language`, default `hi`). Conversation language resolves profile → session → detected → default and locks on turn 1 (`agent_core/src/orchestrator.py`). Mid-call switch via `language_switch_request`, session-scoped, limited to `supported_languages`. No read/write of Signals `preferred_language`. Enums are spoken through Hindi phrases in prompt config. | Seed session language from `preferred_language`; speak `display` labels; send labels or concept IDs on `save_profile`. | §15 Q7, Q8 |
| SMS / WhatsApp | `en` templates only. | None planned. | — |

## 18. Re-check against the current code (2026-12-29)

The account, item and consent APIs were rebuilt after this design was written. The key decision (§3), field modes (§4) and files (§5) stand. Changed here:

| Section | Change | Reason |
|---|---|---|
| §6.1 | `users.preferred_language`, set through `PATCH /users/{user_id}` | The `user` table and `/user/me` are gone; accounts are in `users`, phone and email in `contact` |
| §6.1, §15 Q9 | Child sessions | New since the design |
| §7.2 | `include=display` | The new `/items` routes use `include=` for optional parts |
| §7.2, §15 Q10 | Endpoints outside `/network` | The Exchange replaces the `/network` item and action routes |
| §8.4 | Events instead of a `vocabulary_unmatched` table | Table rules send counts over time to the event pipeline |
| §10 | Rollout order for `fallback_variables`; recipients without an account | `/v1/notify` is strict; guardians and named contacts can now be messaged |
| §11, §15 Q11 | Effect on verified profiles | Verification now signs field values |

The §17 facts were re-checked only in part: the aggregator's language list and the per-deployment voice languages appear unchanged. The bulk upload row was not re-checked, and the worker now onboards rows through the standard Signals APIs.

# Contacts, accounts and sign-in identities (signals-dpg#1042)

Part of Story #1019. Agreed in the Signals rebuild sign-off (item 1, 2026-12-17); the choices below were settled with Aniket on 2026-12-20.

## Why

One `user` row is today the sign-in, the phone and email (plain text), the name, the onboarding org, the consent flags and the admin role. A second sign-in method makes a second user, and bulk, QR and voice find an account by `email OR phone`, first match. The sign-off adopts aggregator-dpg's shape: contact → account → sign-in identity.

## Decisions

| # | Decision | Why |
|---|---|---|
| 1 | New tables `contact`, `users`, `user_identities`, each with a uuid v7 key and the standard metadata. Every foreign key to `user` is re-pointed to `users` in the same sprint, and `user` is dropped in #1044. | Conform to the table standard; all tables are refactored this sprint anyway. |
| 2 | `contact_id` is required on every account except service accounts (check constraint). | Service users (aggregator, search, voice) have no phone; they leave with #1051. |
| 3 | Phone, email and name are stored encrypted with the existing PII key (`encryptPiiBlob`). Phone and email are found by a keyed hash: HMAC-SHA256 with a subkey derived from the same PII key (HKDF, label `contact-lookup:v1`). | All three are personal data on every instance so far. No new secret: every instance already has the PII key. The derived subkey keeps lookup hashes separate from encryption. |
| 3a | Reading them follows today's reveal rules for private profile fields: the person themself, a counterparty with an accepted connection, or an aggregator with `profiles.view_pii` gets the decrypted value; everyone else gets it masked, as phone and email are on cards today. | Same rules as every other private field; no new reveal path. |
| 4 | Contact id is random (uuid v7), not a hash of email and phone. | A derived id changes when the phone or email changes, and the foreign keys cascade. |
| 5 | Phone and email are each optional, but a contact has at least one (check constraint); one contact per phone, one per email. | Many participants are phone-only, and every instance also allows email-only sign-up (`LOGIN_CHANNELS` includes `email`). Changed 2026-12-20 from "phone required" when the backfill found email-only users. |

## Tables

**`contact`** (class `entity`): one row per person's phone or email. It holds only what finds and reaches a person.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `phone_enc` | text, null | encrypted E.164 phone; set together with `phone_hash` |
| `phone_hash` | text, null, unique when set | keyed hash of the E.164 phone; at least one of `phone_hash`, `email_hash` is set |
| `email_enc` | text, null | encrypted, lowercased and trimmed |
| `email_hash` | text, null, unique when set | keyed hash |
| `phone_verified_at`, `email_verified_at` | timestamptz, null | replace the two boolean flags |
| standard metadata | | `created_at/by`, `updated_at/by`, `version` |

**`users`** (class `entity`): one account per contact per type.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `account_type` | `participant` \| `service` | |
| `name_enc` | text, null | encrypted; a person's name, not a way to reach them |
| `contact_id` | uuid, null, FK `contact` ON DELETE RESTRICT | check: required unless `service`; unique on (`contact_id`, `account_type`) |
| carried from `user` | | `age`, `domains`, `role`, `banned`, `ban_reason`, `ban_expires`, `tags`, the `onboarded_*` columns. Ownership columns move with the profile-ownership Story; `role` goes with #1051. |
| standard metadata | | |

Not carried: `email` and `phone_number` (now on `contact`), the two verified flags (now timestamps on `contact`), `location` (unused; a person's location lives on their profile, in `item_locations`), `terms_accepted` / `privacy_accepted` (read from the consent records), `image` (unused).

**`user_identities`** (class `link`): one row per sign-in method.

| Column | Type | Notes |
|---|---|---|
| `user_id` | uuid, FK `users` ON DELETE CASCADE | |
| `provider` | text | `keycloak` today |
| `subject` | text | the Keycloak `sub` |
| standard metadata | | |

Primary key (`provider`, `subject`): a sign-in identity belongs to one account. A natural key instead of a uuid v7, as in aggregator-dpg: the pair is what every lookup uses and never changes.

## How requests find the account

A token's `sub` resolves through `user_identities` to `users.id`. The backfill writes one `keycloak` identity per existing user, with `subject` set to today's `user.id` (which is the Keycloak `sub`). So no Keycloak attribute or claim has to change for participants; services that sent the old id must switch to the new one.

## Order of work

1. **#1042 (this):** add the three tables, the hash/encrypt helpers and their tests. Nothing reads them yet.
2. **adhoc-scripts#39:** backfill contacts, accounts and identities per instance.
3. **#1043:** switch sign-in, registration and lookups (app, bulk, QR, voice) to the new tables; add the new `users.id` columns to referencing tables, backfill them through `user_identities`, switch reads. Name becomes encrypted: reads that show it decrypt only where the reveal rules allow (3a) and mask otherwise.
4. **#1044:** drop the old `user_id` columns and the `user` table.

## Out of scope

Profile ownership and custodian (own Story); redesign of the bulk, QR and voice channels; aggregator-dpg adopting the same changes (open for the architect).

## Open

- D10 (a minor's profile is owned by the guardian's account) still needs product confirmation; these tables do not depend on it.

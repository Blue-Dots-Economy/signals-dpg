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

A token's `sub` resolves through `user_identities` to `users.id`. The migrate step writes one `keycloak` identity per existing user, with `subject` set to today's `user.id` (which is the Keycloak `sub`). So no Keycloak attribute or claim has to change for participants; services that sent the old id must switch to the new one.

## Order of work

1. **#1042:** add the three tables, the hash/encrypt helpers and their tests.
2. **#1043 + #1080 + #1044, one release:** switch every read and write from `user` to the new tables, copy the accounts in the deploy, change the account-id columns to `uuid` with foreign keys, and drop `user`. Detail below.

## #1043 + #1080 + #1044: one hard cut-over

There is no period where both tables are kept up to date. One release stops using `user` entirely, so everything that reads or writes `user` moves at once:

- **Sign-in and creation:** the user writer (first sign-in, admin onboarding, QR, voice, bulk), the token sync and the clash checks use `contact`, `users` and `user_identities`.
- **Lookups by phone or email** use the keyed hash. The phone is normalised to E.164 first; a phone that does not normalise is "not found".
- **Reads of name, email or phone** decrypt from `contact` / `users`. The reveal rules do not change (3a): every such read goes to the person themself, to an internal check, or through the existing PII permission.
- **Account columns** (age, domains, role, ban, tags, `onboarded_*`) are read and written on `users`, including the raw SQL in default-aggregator tagging, metrics recompute and first-login tags.
- **The scripts that insert users** (`create_admin_user`, `seed_purple_dot`) go through the writer.

**Ids are kept (decided 2026-12-20).** An existing person's `users.id` is their current `user.id`, which is already a UUID (better-auth used `randomUUID`; Keycloak ids are UUIDs) and their Keycloak `sub`, so `request.user.id` and every stored owner id keep their values. Service accounts are the exception: their ids are `usr_<uuid>`, and their `users.id` is the UUID after the prefix. Only the rows holding a service id change. New accounts get uuid v7, and a new person's Keycloak id is set to it, as `/admin/participant` does today.

**One release, one deploy (#1044).** The migrations and the account copy run in a single migrate step, in this order:

- `0000`-`0031`: the existing migrations (`0030` drops the four old foreign keys to `user`: `items.created_by`, `item_actions.performed_by_service_user_id`, `member.user_id`, `apikey.user_id`).
- The account copy: contacts, accounts and identities from `user`, with the kept ids and `usr_` stripped.
- `0032` (custom): the 13 account-id columns become `uuid`, and `items.created_by` and `item_actions.performed_by_service_user_id` get foreign keys to `users`.
- `0033` (generated): foreign keys on `member` and `apikey` (`ON DELETE CASCADE`) and on `consent_record`, `minor_guardian`, `pii_reveal_audit` (both columns) and `item_metrics` (`NO ACTION`); the indexes; `DROP TABLE "user"`.

The 13 columns are the ones that hold account ids. The four `*_item_owner` columns on `item_actions` and `action_events` are `uuid` with no foreign key, because they can name an account on another instance.

`apikey.reference_id`, `item_verification.verified_by` and `aggregator_default_audit.changed_by` hold org ids or database roles, not account ids. They stay `text`.

**Does not depend on #1051.** `member` and `apikey` keep working with the kept ids; their foreign keys cascade on delete.

**Cut-over per instance (scheduled downtime, one deploy):** no request may reach the API between the stop and the end of the deploy. A sign-in in the gap would give an existing person a new, empty account, and a service caller would fail. The downtime keeps every caller out; there is no guard in code.

1. Announce the downtime and stop every caller: close the Signals API ingress (or put it in maintenance mode), scale aggregator-dpg's api and worker to zero, stop the voice bot and signals-search's relevance calls, and suspend the `campaign-manager-platform-sync` and `s3-export-<slug>` CronJobs.
2. Scale the API to zero.
3. Take the database snapshot, so no write is lost on rollback.
4. Deploy the release. The migrate Job (`apps/api/scripts/migrate.mjs`, with `SIGNALS_PII_KEY`) runs migrations up to `0031`, copies the accounts from `user` into `users`, `contact` and `user_identities` (contact details encrypted, `usr_` stripped from ids), then runs `0032` and `0033`.
5. If the migrate step refuses, it has written nothing. Fix the rows it names (see below) and deploy again.
6. Scale the API up, reopen the ingress, and resume the callers and CronJobs.

Rollback, any time before step 6: restore the snapshot and deploy the previous release. After step 6 there is no rollback: the old release cannot read accounts created after the cut.

**What the migrate step refuses.** It checks before it writes anything and stops when it finds any of these:

- an id in one of the 13 columns that is not a uuid;
- an id that matches no account, in a column that gets a foreign key;
- a blocked user.

It prints `table.column` with a count and at most 5 ids per column, never personal data. An API key with no account (`user_id` NULL) is refused as an unknown key.

**Outside Signals:** aggregator-dpg stores no Signals user id (its tables hold org ids only). bluedots-automation's `provision_service_users.sql` writes `user`, `member` and `apikey`: it must write the service account through `users`/`user_identities` instead of `user` (a plain uuid id, no `usr_`), in the same release. signals-search reads `apikey.user_id` as the caller id; the values change only by losing `usr_`.

**#1044** ships in the same release (see the next section): it changes the 13 account-id columns to `uuid`, adds the foreign keys and drops `user`. Nothing reads `user` after the cut.

## Out of scope

Profile ownership and custodian (own Story); redesign of the bulk, QR and voice channels; aggregator-dpg adopting the same changes (open for the architect).

## Open

- D10 (a minor's profile is owned by the guardian's account) still needs product confirmation; these tables do not depend on it.

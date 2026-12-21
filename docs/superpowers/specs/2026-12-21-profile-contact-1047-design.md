# Contacts named on a profile (#1047) — design

Story #1023, epic TE-REBUILD. Sign-off: item 2 of the Signals rebuild sign-off (2026-12-18).

## Why

A profile can name a person who is not its owner: a job posting names its hiring manager. Today that person is only an encrypted field inside the profile, so Signals cannot see the link. Voice fencing (#1063) and "the hiring manager sees the posting on first sign-in" both need the link as data.

## Decided

- **The link comes from profile fields** (user, 2026-12-21). A domain declares which of its fields name a contact and with what role. Signals keeps the links in step on every write path; callers change nothing.
- **Table `profile_contact`** (sign-off): links one profile to one contact with a role. No status; created at/by only; added or removed, never edited. Unique (profile, contact, role). Foreign keys on both sides with explicit `ON DELETE`.
- **Orphan contacts** (sign-off): a contact with no account and no link is deleted in the same transaction that removes its last link.
- **Retire** removes the profile's links; orphans are then deleted (sign-off).
- **Self-match keys on the contact** (sign-off): an action is refused when the source and target profiles' owner accounts share a contact, not only when they are the same account.

## The network.json key

`contact_fields` cannot be reused: seeker domains map it to the owner's own phone. A new optional per-domain key:

```json
"named_contacts": [
  { "role": "hiring_manager", "phone": "hiringManagerPhoneNumber", "email": "hiringManagerEmail" }
]
```

- `role`: lower snake case. Each entry names a `phone` field, an `email` field, or both.
- Unknown field names fail config load, like other field references.
- A domain without the key gets no links. bluedots-schemas adds it for `blue_dot` provider (`hiring_manager`) and service_provider (`contact_person`) in a separate PR.

## Behaviour

1. On create and on every update that changes a named field, Signals resolves the contact: phone hash first, else email hash, else a new contact row with both. The email is added to a new contact only if no other contact holds it.
2. Links that no longer match the fields are removed; new ones are added. A removed link deletes its contact if it is now an orphan.
3. A value equal to the owner's own contact is not linked: the owner is not a named contact.
4. A value that fails normalisation (not `+<cc><number>`, not an email) is skipped and logged, never stored as a contact.
5. Retire removes all the profile's links in its transaction.

## Out of scope

- Telling the named person they were added (product question).
- The guardian role (D10, product to confirm). The key supports any role, so guardian needs config, not code.
- Showing the posting to the named person on first sign-in, and voice fencing (#1063).
- Explicit add/remove routes (not needed while links come from fields).

## Existing profiles

A one-off backfill in adhoc-scripts creates links for existing profiles of domains that declare `named_contacts` (no data tools in release branches). Runs after deploy; idempotent.

## Open for the builder

- `items` is partitioned: the foreign key to it references its full primary key.
- Concurrency between a link insert and an orphan delete on the same contact.

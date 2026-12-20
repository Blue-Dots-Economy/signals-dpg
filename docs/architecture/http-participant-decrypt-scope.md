# Participant decrypt: ownership and domain scope

Describes `scopeConditions` in `apps/api/src/routes/v1/admin/participant_decrypt.ts` (`POST /api/v1/admin/participant/decrypt`).

## Ownership

Ownership is keyed on each profile's custodian, `items.custodian_org_id`, never on `item_metrics`. `item_metrics` is a lazily materialised analytics cache, filled only when an aggregator views its dashboard or export, so keying on it would silently drop items that were never dashboarded.

- aggregator: only profiles it is the custodian of, and only in the domains it declares.
- network_service: every item in the networks this instance serves.

The custodian is set when the profile is created (the owner account's onboarding org at that moment) and changes only through `POST /api/v1/item/custodian` (#1048). A move takes decrypt away from the old org and gives it to the new one at once; the owner account's `users.onboarded_by_org_id` is not changed by a move.

## Why the domain filter as well

Custodian is per profile, but before #1045 ownership was the per-account `users.onboarded_by_org_id`, and the backfill copied it onto every profile of the account. If a legacy account spans two domains with different default aggregators, both of its profiles carry the same custodian. A new profile takes the acting aggregator, else the custodian of the person's newest non-retired profile in the same domain, else that binding's default. So a legacy profile with the wrong custodian also passes it on to later profiles in its domain; the domain filter below still applies to them. Filtering on the org's declared domains means a leak needs both invariants to fail.

The scope source is the org's `metadata.domains`, the same source `aggregator/dashboard.ts` and `aggregator/export.ts` use, so an aggregator decrypts exactly the populations it reports on. An aggregator with no declared domains is refused with `400 NO_DOMAINS_CONFIGURED` rather than defaulting to all domains.

## Consequence: access follows metadata edits

The domain scope is read live. `POST /api/v1/admin/aggregator/upsert` rewrites `metadata` wholesale on every sync from aggregator-dpg, so a sync that drops a domain also revokes decrypt for that domain's profiles. This is accepted because dashboard and export already behave the same way.

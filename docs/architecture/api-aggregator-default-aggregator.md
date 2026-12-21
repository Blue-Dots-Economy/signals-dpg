# Default aggregator tagging

Code: `apps/api/src/services/aggregator/default_aggregator.ts`; migrations `0013`, `0014`, `0016` in `apps/api/drizzle/`.

## Why it exists

A user arriving through an uncontrolled inbound path (portal self-signup, or a cold call to the network-hosted voice agent) has no aggregator of their own. Without one, nobody is responsible for verifying that person and nobody can decrypt them. A profile created with no aggregator acting on the person's behalf, and no earlier live/draft/paused profile of theirs in the same `(network, domain)` with a custodian, takes the default aggregator of that binding as its custodian (`items.custodian_org_id`), the tenancy key for participant reads, action authorisation and PII decryption. The account itself is tagged too (`users.onboarded_by_org_id`, write-once), which records who onboarded the person and feeds the `owner_required` go-live gate. Tagging an account later also fills in the custodian of its profiles in that binding that had none; a profile moved to another custodian (`POST /api/v1/item/custodian`) keeps its new custodian.

The default aggregator is a real, already-approved aggregator org that the network admin nominates through a backend/support request: a hand-written UPDATE of `organization.default_for_bindings`. There is no API for it. The database enforces the rules: a CHECK that the org is `type='aggregator'` (0013), a trigger for per-binding exclusivity that also rejects a binding whose domain the org does not declare, and an audit trigger (0014).

It is never system-generated: a system-minted org has no enabled Keycloak user, so the unverified queue it owns would be one nobody can open. The database can only prove `type = 'aggregator'`; `organization` has no approval column, so "already approved" is a runbook guarantee, not an enforced one.

## Resolution is per binding

`default_for_bindings` is per `<network>/<domain>`, and lookups are per binding. One aggregator may hold several bindings, and different aggregators may hold one binding each. Postgres cannot unique-index an array element, so per-binding exclusivity is the `organization_default_binding_exclusive` trigger.

Several defaults coexist safely because custody is per profile: each profile's custodian is the aggregator that created it on the person's behalf, else the custodian of the person's newest non-retired profile in the same binding, else the default of that binding, never the account's onboarding org, so a person with profiles in two domains has each one under its own domain's aggregator. `participant_decrypt` additionally filters on the acting org's declared domains.

## Tagging is per account

Account ownership (`users.onboarded_by_org_id`) is decided once, by the first domain the person joins, so tagging runs where a domain is established (`tagUserForDomain` from signup extras and `POST /api/v1/user/domains`; `create_item` calls `tagUserWithDefaultAggregator` directly with the request's concrete network) rather than on every item write. A later domain does not retag the account, but its profiles still get their own domain's default as custodian at create. The tag's custodian fill-in touches only the tagged binding's profiles. The `owner_required` go-live gate only reads the account tag (`resolveOwnerGateContext`).

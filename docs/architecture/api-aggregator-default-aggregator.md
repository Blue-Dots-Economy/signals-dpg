# Default aggregator tagging

Code: `apps/api/src/services/aggregator/default_aggregator.ts`; config: `packages/config/src/default_aggregators.ts`.

## Why it exists

A user arriving through an uncontrolled inbound path (portal self-signup, or a cold call to the network-hosted voice agent) has no aggregator of their own. Without one, nobody is responsible for verifying that person and nobody can decrypt them. A profile created with no aggregator acting on the person's behalf, and no earlier live/draft/paused profile of theirs in the same `(network, domain)` with a custodian, takes the default of that binding as its custodian (`items.custodian_org_id` and `items.custodian_coordinator_id`), the key for participant reads, action authorisation and PII decryption. The account itself is tagged too (`users.onboarded_by_org_id` and `users.onboarded_by_coordinator_id`, write-once), which records who onboarded the person and feeds the `owner_required` go-live gate. Tagging an account later also fills in the custodian of its profiles in that binding that had none; a profile moved to another coordinator (`POST /api/v1/items/{item_id}/custodian`) keeps its new one.

## Setting it

`DEFAULT_AGGREGATORS` names one organisation and one coordinator per binding, comma-separated:

```
DEFAULT_AGGREGATORS=blue_dot/seeker=<organisation uuid>:<coordinator uuid>,blue_dot/provider=<organisation uuid>:<coordinator uuid>
```

Both ids are aggregator-dpg's own (`organisations.id`, `users.id`). A malformed entry stops the API from starting. Signals cannot check that the organisation is approved or that the coordinator belongs to it; whoever sets the value must. Name a coordinator who can sign in, or nobody but the organisation's owner can open the profiles that land there.

Changing the value affects new arrivals only. Profiles already tagged keep their custodian.

## Resolution is per binding

Several defaults coexist safely because custody is per profile: each profile's custodian is the aggregator that created it on the person's behalf, else the custodian of the person's newest non-retired profile in the same binding, else the default of that binding, never the account's onboarding org, so a person with profiles in two domains has each one under its own domain's aggregator.

## Tagging is per account

Account ownership is decided once, by the first domain the person joins, so tagging runs where a domain is established (`tagUserForDomain` from signup extras and from declaring a domain through `PATCH /api/v1/users/{user_id}` (`declareAccountDomain`); `create_item` calls `tagUserWithDefaultAggregator` directly with the request's concrete network) rather than on every item write. A later domain does not retag the account, but its profiles still get their own domain's default as custodian at create. The tag's custodian fill-in touches only the tagged binding's profiles. The `owner_required` go-live gate only reads the account tag (`resolveOwnerGateContext`).

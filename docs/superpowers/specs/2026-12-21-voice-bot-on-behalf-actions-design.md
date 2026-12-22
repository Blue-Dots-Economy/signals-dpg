# Voice bot: see, list and update a participant's actions

Issue: #1092. Built on the code each instance runs today: `202609-s1-rc7` for ALIMCO, and `202611-s1-rc2` for up-gzb and Dharwad. Also carried into `feature`. See "Where the change is made".

## Summary

The voice bot already calls Signals with its API key and acting org to look up a participant and to send an action for them. It cannot see, list or answer the participant's actions. This change adds that to three existing APIs:

| API | Today | After |
|---|---|---|
| `GET /admin/participant` | Returns profiles, no actions | Returns each profile's actions when asked with `include_actions=true` |
| `GET /action/fetch` | Only the logged-in user's actions | The bot can list a participant's actions by sending `acting_as_user_id` |
| `POST /action/update-status` | Only the logged-in user can accept, reject or cancel | The bot can do it for a participant by sending `acting_as_user_id` |

**Nothing changes for anyone who does not send the new input.** The app, aggregator-dpg and every existing call get the same response as today.

## How the bot calls all three

The same two headers the bot already sends to `GET /admin/participant` and `POST /action/perform`:

```
x-api-key: <bot key>
x-acting-org-id: <bot org>
```

No authentication change is needed. The action APIs already accept `x-api-key`. The app never sends a key: it uses its login cookie.

## Minors are always refused

The bot cannot read or change a minor's actions through any of the new paths:

| API | What happens for a participant under 18 |
|---|---|
| `GET /admin/participant` | Already refused today with 400 `U18_NOT_ALLOWED`. No change. |
| `GET /action/fetch` with `acting_as_user_id` | Refused with 400 `U18_NOT_ALLOWED` |
| `POST /action/update-status` with `acting_as_user_id` | That row is refused with `MINOR_ACTION_CHANNEL_BLOCKED` |

- **Always** means for every status (accept, reject and cancel) and in every domain. It is not limited to domains where the app asks for a guardian's approval.
- This is stricter than `perform`, which blocks the bot for a minor only in those guardian domains.
- A minor acts only in the app, where the guardian flow exists.
- **No age on file** is treated the same way as `perform`: refused only where the profile is in a guardian domain (the seeker domain in every current network), allowed in other domains.
  - `fetch`: refused with 400 `U18_NOT_ALLOWED` when the participant has any profile in a guardian domain.
  - `update-status`: the row is refused with `MINOR_ACTION_CHANNEL_BLOCKED` when the participant's own profile on that action is in a guardian domain.
  - In practice this almost never happens: a guardian-domain profile cannot go live without an age, and an action needs live profiles, so such a participant has no actions. The bot should ask for the age before acting.
- `GET /admin/participant?include_actions=true` returns no actions for a minor's profiles, or for a profile in a guardian domain whose owner has no age on file. The profiles themselves are listed as today: an aggregator still gets them for the participants it onboarded.

## 1. `GET /api/v1/admin/participant`

### Today

```
GET /api/v1/admin/participant?phone_number=91XXXXXXXXXX
x-api-key: <bot key>
x-acting-org-id: <bot org>
```

```json
{
  "user_id": "u-123",
  "compliance": [ { "key": "user_terms", "value": true }, … ],
  "items": [
    { "item_id": "p-1", "item_domain": "seeker", "lifecycle_status": "live", "item_state": { … }, … }
  ]
}
```

No actions.

### Change

- New optional query parameter: `include_actions=true`.
- With it, each item gets an `actions` list.
- Without it, nothing changes: same response, no extra database query.

It is opt-in because aggregator-dpg calls this API on every registration, only to check whether the person exists, and never needs the actions.

### After

```
GET /api/v1/admin/participant?phone_number=91XXXXXXXXXX&include_actions=true
x-api-key: <bot key>
x-acting-org-id: <bot org>
```

```json
{
  "user_id": "u-123",
  "compliance": [ … same as today … ],
  "items": [
    {
      "item_id": "p-1", "item_domain": "seeker", "lifecycle_status": "live", … same as today …,
      "actions": [
        {
          "action_id": "a-1",
          "action_type": "connect",
          "action_status": "created",
          "direction": "received",
          "counterparty_item": {
            "item_network": "purple_dot", "item_domain": "provider",
            "item_type": "profile_1.0", "item_id": "p-9",
            "item_instance_url": "https://…"
          },
          "remarks": null,
          "created_at": "2026-12-01T10:00:00.000Z",
          "updated_at": "2026-12-01T10:00:00.000Z"
        }
      ]
    }
  ]
}
```

- **Every status**, including closed ones (`created`, `accepted`, `rejected`, `cancelled`). Here `action_status` is the action's **current** status.
- `direction`:
  - `sent`: the participant started it;
  - `received`: someone sent it to the participant.
- `counterparty_item` only points to the other profile. **It has no name or contact details of the other party.** For those, the bot uses `fetch` (section 2).
- Newest first, at most 100 actions per profile (agreed). If a profile has more, the item also gets `"actions_truncated": true`.
- The same profiles as today: an aggregator still sees only the participants it onboarded, and now their actions too.
- Minors: no actions are returned, even to the aggregator that onboarded them (see "Minors are always refused").
- With `include_actions=true`, the user behind the key must be a member of the org in `x-acting-org-id`, as on `fetch` and `update-status`; otherwise 403 `ACTING_ORG_NOT_MEMBER`. Lookups without the flag are unchanged.

## 2. `GET /api/v1/action/fetch`

### Why the bot needs this as well as section 1

Section 1 shows the bot which actions exist, but not who the other party is. To say "your request to ABC Enterprises was accepted", the bot needs the other party's name, hidden or shown exactly as the participant sees it in the app.

This API already does that for the app's My Actions page. Letting the bot call it reuses the same rules instead of copying them into section 1, where a mistake could show the bot a name the participant is not allowed to see.

### Today

The app calls it with the login cookie:

```
GET /api/v1/action/fetch?ownership_role=all&action_status=created&limit=20
Cookie: sid=…
```

```json
{
  "meta": { "total": 1, "limit": 20, "offset": 0, "applied": { … } },
  "actions": [
    {
      "action_id": "a-1", "action_type": "connect", "action_status": "created",
      "source_item_id": "p-9", "target_item_id": "p-1",
      "source_item_name": "ABC Enterprises", "target_item_name": "Ravi",
      "ownership_roles": ["received"], "created_at": "…", "updated_at": "…", …
    }
  ]
}
```

Here `action_status` in the query is a **filter**: list only actions whose current status is `created`.

If the bot calls it with its key, the API treats the bot as the user. The bot owns no profiles, so it gets an empty list.

### Change

- **One new optional query parameter: `acting_as_user_id`**, the participant's `user_id` from section 1.
- Every existing filter stays as it is: `ownership_role`, `action_status`, `action_type`, `item_id`, `q`, `sort`, `limit`, `offset` and the rest.

### After

```
GET /api/v1/action/fetch?acting_as_user_id=u-123&ownership_role=all&action_status=created&limit=20
x-api-key: <bot key>
x-acting-org-id: <bot org>
```

**Response:** the same format as today, with the participant's actions, exactly as the participant sees them in the app.

**Errors:**

| When | Response |
|---|---|
| `acting_as_user_id` sent without `x-acting-org-id` (for example from the app) | 400 `CANNOT_OVERRIDE_SELF` |
| The acting org is an aggregator | 403 `ACTING_ORG_TYPE_NOT_ALLOWED` |
| The calling key's user is not a member of the org in `x-acting-org-id` | 403 `ACTING_ORG_NOT_MEMBER` |
| Participant not found | 404 `USER_NOT_FOUND` |
| Participant is under 18, or has no age on file and a profile in a guardian domain | 400 `U18_NOT_ALLOWED` |
| `item_id` is not the participant's | 403 `FORBIDDEN_ITEM` (as today) |

**Who may use it:** only the voice bot's org (`network_service`). On the ALIMCO branch, `voice` orgs are allowed too, because that release has that org type.

This API stays closed to aggregators: an aggregator key could call it directly whatever aggregator-dpg's code does, so the limit is enforced in Signals. An aggregator sees actions only through `include_actions` on the participant lookup (section 1), and only for the adult participants it onboarded.

**Org membership:** the user behind the key must be a member of the org named in `x-acting-org-id`. This check is made only on these on-behalf paths; the shared acting-org check used by every other API is unchanged.

**Not changed:** the Excel export and the contact-details API stay app-only. The bot never gets the other party's phone or email.

## 3. `POST /api/v1/action/update-status`

### What `action_status` means here

In this request, `action_status` is the **new status to set**, not the current one. The API reads the current status from the stored action itself.

| Send | Meaning | Who can send it |
|---|---|---|
| `"action_status": "accepted"` | accept the request | the receiver |
| `"action_status": "rejected"` | reject the request | the receiver |
| `"action_status": "cancelled"` | withdraw a request the participant sent | the sender, only before the receiver answers |

These are the statuses in the current network configs. The allowed list comes from each network's config.

### Today

The app calls it with the login cookie. The body is always a list, even for one action:

```
POST /api/v1/action/update-status
Cookie: sid=…

[
  {
    "action_id": "a-1",
    "action_status": "accepted",
    "consent": { "acknowledged": true, "version": 1 }
  }
]
```

```json
{
  "results": [
    { "index": 0, "status": "success", "action_id": "a-1", "action_type": "connect",
      "action_status": "accepted", "update_count": 1 }
  ],
  "summary": { "total": 1, "succeeded": 1, "failed": 0 }
}
```

- `consent` is needed only for `accepted`, because accepting shares the participant's details with the other party.
- In the response, `action_status` is the status the action now has.

If the bot calls it with its key, every row fails, because the bot owns neither profile:

```json
{
  "results": [ { "index": 0, "status": "error", "error": "NOT_TARGET_ITEM_OWNER",
                 "message": "update-status may only be called by the target item owner." } ],
  "summary": { "total": 1, "succeeded": 0, "failed": 1 }
}
```

### Change

- **One new optional field on each row: `acting_as_user_id`.**
- The API then checks everything it checks today, for the participant instead of the logged-in user:
  - only the receiver can accept or reject;
  - only the sender can cancel, and only before the receiver answers;
  - both profiles must be live.

### After

```
POST /api/v1/action/update-status
x-api-key: <bot key>
x-acting-org-id: <bot org>

[
  {
    "action_id": "a-1",
    "action_status": "accepted",
    "acting_as_user_id": "u-123",
    "consent": { "acknowledged": true, "version": 1 }
  }
]
```

**Response:** the same success response as today.

**Errors (per row, so other rows in the same call still go through):**

| When | Error |
|---|---|
| `acting_as_user_id` sent without `x-acting-org-id` | `CANNOT_OVERRIDE_SELF` |
| The acting org is an aggregator | `ACTING_ORG_TYPE_NOT_ALLOWED` |
| The calling key's user is not a member of the org in `x-acting-org-id` | `ACTING_ORG_NOT_MEMBER` |
| Participant not found | `USER_NOT_FOUND` |
| Participant is under 18, or has no age on file and their profile on this action is in a guardian domain | `MINOR_ACTION_CHANNEL_BLOCKED` |
| `accepted` sent without `consent` | `CONSENT_REQUIRED` (as today) |
| Participant is not the receiver (accept or reject) | `NOT_TARGET_ITEM_OWNER` (as today) |
| Participant is not the sender (cancel) | `NOT_SOURCE_ITEM_OWNER` (as today) |
| Cancel after the receiver answered | `RECEIVER_ALREADY_ACTED` (as today) |

- **Every status** the app allows can be set.
- **Same status again:** if the action already has the status sent (for example the bot retries an accept), nothing is changed: no update, no consent record, no notification. The row succeeds with the action as it is. This applies only to on-behalf rows; the app behaves as today.
- **Consent on accept:** the bot sends the same `consent` field the app sends, and that the bot already sends on `perform`. It is saved as the participant's consent, together with the status change. If saving the consent fails, the status change is undone.
- **Notifications:** the other party gets the same email or SMS as when the participant acts in the app.
- **Who acted:** see "Recording that the bot made the change" below.
- **Who may use it:** the same as `fetch`: only the voice bot's org, plus `voice` orgs on ALIMCO. Aggregators are refused.

### Recording that the bot made the change

**Today, when the participant updates an action in the app,** these records are written to the database:

| Record | What it holds |
|---|---|
| The action row (`item_actions`) | The new status, the update count (+1), the time and remarks |
| A history row (`action_events`) | One row per status change: both sides' owners, the new status and the change details |
| A consent row (`consent_record`), on accept only | That the participant agreed to share their details, with the document version |

None of them says who made the change. Today it can only be the participant, because only the owner can update their action.

**When the bot updates for the participant,** the same three records are written in the same way. Two things are added so a bot change can be told apart from an app change:

1. **The consent row is marked**, for accepts. Its existing `metadata` field gets `{ "via": "action_update_on_behalf", "acting_org_id": "<bot org>" }`. `POST /admin/participant` already marks consent taken by an external service the same way (`via: "admin_participant"`). Consent is the record that matters most, because it is what allows the participant's details to be shared.
2. **A log line** for every bot update (accept, reject or cancel), naming the action, the new status, the bot's org, the bot's service user and the participant.

**Not done now:** new "updated by" columns on the action. That needs a database migration on both hotfixes. The marked consent row and the log line are enough for now; the columns can be added on `feature` later if a queryable record of every bot update is needed.

## Code to change

| File | Change |
|---|---|
| `packages/schemas/src/admin/participant.ts` | `include_actions` on the request; optional `actions` and `actions_truncated` on each item |
| `apps/api/src/routes/v1/admin/participant_read.ts`, `_participant_items.ts` | Read the actions for the returned items when `include_actions=true`: one query, newest first, 100 per profile |
| `packages/schemas/src/api/action_schemas.ts` | `acting_as_user_id` on the fetch query and on the update-status row |
| `apps/api/src/routes/v1/action/fetch_actions.ts` | Use the participant instead of the logged-in user when `acting_as_user_id` is sent; refuse aggregators and minors |
| `apps/api/src/routes/v1/action/update_action_status.ts` | Same, plus the participant's consent row (marked as made by the bot) and the log line |
| `docs/operations/integrating-dpgs.md`, `openapi.json` | Document the three additions |

## Where the change is made

The change is made on top of the code each instance runs today, not on the latest `feature`, so nothing else ships with it.

| Instances | Runs today | Change built on | Work branch | PR into |
|---|---|---|---|---|
| ALIMCO | Signals API image `202609-s1-rc7` | tag `202609-s1-rc7`, the tip of `hotfix/202609-s1-rc5` | `hotfix/202609-s1-rc7-voice-actions` | `hotfix/202609-s1-rc5`, the branch earlier ALIMCO hotfixes went into |
| up-gzb, Dharwad | Signals API image `202611-s1-rc2` | tag `202611-s1-rc2`, the tip of `hotfix/202611-s1-rc1` | `hotfix/202611-s1-rc2-voice-actions` (built first) | `hotfix/202611-s1-rc1`, the branch the `202611-s1` hotfixes went into |
| Next releases | — | `feature` | a branch from `feature` | `feature`, so the change is not lost |

- The change is written once on the up-gzb/Dharwad branch, then copied to the ALIMCO branch. The ALIMCO release differs in two places:
  - it also allows the `voice` org type;
  - its update-status code has the minor bulk switch.
- Each hotfix PR, once merged, gets a new hotfix tag, which builds the image that is deployed.

## Tests

For each API:
- A call without the new input gives exactly today's response.
- The bot's call works for an adult participant.
- Each error in the tables above.
- A minor is refused, for every status on `update-status` and in a domain without a guardian requirement.

Specific cases:
- **Participant lookup:** every status; both directions; the 100-per-profile limit; an aggregator sees only its own profiles' actions.
- **Update-status:** accept with consent saves the status and the participant's consent, marked as made by the bot; reject; cancel; a call with one good row and one failing row returns both results.

## Out of scope

- The voice bot's own changes in ai-diffusion-dpg.
- The other party's phone or email after an accept.
- Moving service callers to token-based access (#1013).

# Guardian OTP notification templates (U18, #294)

Signals generates, stores (sha256 in Redis) and verifies every guardian OTP.
notification-service (NS) only carries it. Each send is one `/v1/notify` event:

- `guardian.otp.profile`, `guardian.otp.action_initiate` (a request sent from
  the minor's profile), `guardian.otp.action_accept` (a request accepted on it)
  and `guardian.otp.action_bulk` for the #294 scenarios, and
  `guardian.otp.generic` for a code with no scenario. `guardian.otp.account` is
  no longer sent: since #1095 a minor has no account of their own, so there is
  no guardian sign-up step.
- No `domain` (the null-domain policy applies), priority `urgent`, and no
  idempotency key: every challenge is its own send.
- `to` is the guardian's own verified sign-in contact (#1095): the parent or
  guardian owns the minor's profile, so the OTP goes to the profile owner's
  verified phone (E.164), else their verified email. There is no separately
  captured guardian contact. Only an owner who is a known adult receives one
  (`GUARDIAN_MUST_BE_ADULT` otherwise).
- Variables: `message` (the OTP), `parentName`, `domain`, `org` and `teamName`;
  the bulk scenario adds `noun` and `orgList` (organisation names joined as
  `A, B and C`). `guardian.otp.generic` sends `message` only.

The policy for each event is `first_available`: the email template
`guardian.<kind>` (both connect stages use `guardian.action`; `otp.generic` for
no scenario) when the contact is an email, and an SMS template when it is a
phone: the network's per-scenario SMS template where its `sms.properties` names
one (ALIMCO), else `login_otp`.

- **Email** — the per-scenario copy below is an NS template, edited through the
  NS admin API (see `docs/operations/email-copy-overrides.md`).
- **SMS** — a per-scenario DLT template where the network has one (its id and
  text are deployment config, seeded by NS), otherwise the `login_otp` template
  the login OTP uses, carrying only the code in `message`. NS seeds both from
  its vendor settings.

Every guardian policy names both templates, so NS publishes it only once
`login_otp` is active. Every cluster that sends guardian OTP, by email or SMS,
configures `login_otp` in NS (`SMS_LOGIN_OTP_TEMPLATE_ID` for msg91;
`PINNACLE_LOGIN_OTP_TEMPLATE_ID` with `SMS_LOGIN_OTP_BODY` for pinnacle)
**before the first NS boot that loads `NS_SEED_FILE`**. On a cluster where it
was configured later, publish the guardian policy drafts through
`/v1/admin/policies` (`POST /v1/admin/policies/:id/publish`).

Common:

- The OTP is **valid for 10 minutes** (`GUARDIAN_OTP_TTL_SEC = 600`). The email
  states this and "Do not share it with anyone"; the SMS says whatever the DLT
  OTP template says.
- Variables are **always filled**: `parentName` is the profile owner's own
  account name. When it or the provider title cannot be resolved, Signals sends
  `parentName` `there`, `domain` the `teamName`, and `org` `the organisation`.
- The "Team {name}" sign-off comes from the network's copy. In blue_dot and
  purple_dot (and their brands) the `guardian.account`, `guardian.profile` and
  `guardian.action` templates carry fixed text (`Team EkStep`, `Team ALIMCO`);
  `guardian.action_bulk`, and every guardian template in orange_dot and
  yellow_dot, use the `teamName` variable, from `INSTANCE_NAME`.
  `otp.generic` has no sign-off. The From address is NS deployment config.
- An NS refusal or transport failure is logged (event type, status, NS error
  code; never the OTP or the contact). The guardian sign-off route answers `503`
  `OTP_PROVIDER_UNAVAILABLE`. Action routes, single or bulk, report it
  per item as `OTP_PROVIDER_UNAVAILABLE` (`guardianGateFailure` in
  `apps/api/src/services/guardian_action_gate.ts`).

## Copy (from #294)

**profile** — Hi `{parentName}`, Your ward has requested to create a profile on
`{domain}`. This profile will help your ward in discovering, and matching to
relevant services and opportunities. Use the given OTP to agree to create their
profile. Team EkStep. `{otp}`. This OTP is valid for 10 minutes. Do not share it
with anyone.

**connect / connect_accept / apply / apply_accept** — Hi `{parentName}`, Your
ward has requested to connect to `{providerOrgName}`. This will share your ward's
profile details, along with name, phone, and email with the organisation. Use
the given OTP to allow `{providerOrgName}` to access your ward's details. Team
EkStep. `{otp}`. This OTP is valid for 10 minutes. Do not share it with anyone.

> Note (#294 scope): "what they offer" is intentionally **not** sent as a
> variable — there is no canonical schema field for it across networks. If a
> template needs it later, add the resolution in `guardian_action_gate.ts` and a
> new variable here.

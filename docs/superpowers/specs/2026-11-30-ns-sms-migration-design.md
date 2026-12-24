# Design: ALIMCO and up-gzb SMS on `/v1/notify`

Part of notification-service#168.

## Problem

After the `/v1/notify` cutover branches were cut, SMS shipped on the old `/notify` path:

- **ALIMCO (Pinnacle):**
  - 20 event SMS sent by Signals (`dispatch_sms.ts` and `purple_dot/alimco/sms.properties`);
  - per-app sign-in / sign-up OTP SMS chosen by Keycloak (`OtpTemplateRouting`).
- **up-gzb (MSG91):** per-app sign-in / sign-up OTP SMS and `login_otp`, configured in its private deployment values. Its MSG91 templates expect the variables `num` (the code) and `urg` (a fixed whitelisted link).

The cutover removes the old path, so both move to `/v1/notify` in the same release.

## Source of truth

ALIMCO's approved DLT sheet (`PurpleDots_Templates_approved_Final_with_status.xlsx`):

- 20 event templates and 2 OTP templates, each with its DLT ID and exact text. The texts equal `purple_dot/alimco/sms.properties` word for word.
- The 10 failure templates are out of scope: no event raises them.

## Decisions

### 1. Template storage

- SMS DLT IDs and texts stay **private deployment config**, as every SMS template already is.
- NS seeds them into its template registry at boot, from the rows the vendor already reads:
  - `MSG91_TEMPLATE_*`;
  - `PINNACLE_TEMPLATE_*`;
  - `PINNACLE_TEMPLATES_FILE`.
- Seeding is seed-if-absent, the same rule as `login_otp`. It runs before the catalogue seed, so the policies that name these templates publish.

### 2. Template shape

- **Pinnacle (ALIMCO):** NS sends the final text. Each template has exactly one whitelisted link, so the link is written into the text exactly as approved. Signals never sends it.
- **Variables:** the remaining variables reuse the names ALIMCO's email templates already use on the same events:
  - `name`: the other party in connect;
  - `org` and `message`: guardian OTP;
  - `reference`: support.

  The one exception is `requestType`, the lowercase support request type the SMS says.
- **Per-app OTP templates** (`signals_*`, `aggregator_*`): these carry `message` only.

### 3. NS: variable rename and fixed value

MSG91 matches variables by name. A template variable may now set:

- `from`: the caller's name for the value, e.g. Keycloak's `message`;
- `value`: a fixed value the caller never sends.

These are valid on provider-rendered (MSG91) templates only. up-gzb's existing rows carry over unchanged, and its login SMS keeps working on `/v1/notify`.

### 4. Keycloak

- The `http` provider sends `main`'s routed key (e.g. `signals_signup_otp`) as `template_key`, or `login_otp` when no app is routed.
- It sends only `message`.

### 5. Signals

- **Phone numbers:** events carry `to.phone` where the old path sent SMS:
  - the owner's or recipient's verified phone, in E.164;
  - for an aggregator onboarding, the number the aggregator supplied.
- **Support:** the support request event also carries the requester's verified account phone. The email channel goes to the support desk; the SMS channel confirms receipt to the requester.
- **Guardian connect:** splits into `guardian.otp.action_initiate` and `guardian.otp.action_accept`. Both use the `guardian.action` email. Bulk approval keeps the generic `login_otp` SMS.
- **Catalogue generator:** reads a directory's `sms.properties` (network, then brand) and adds the SMS template beside the email for each case it names. Networks without one are unchanged.
- **Removed:** the old SMS sender, its template loader and the per-instance SMS files path.

## Testing

- **NS unit tests:** `from` / `value` in the contract, render and publish; the seeding of configured rows.
- **Keycloak unit tests:** routed `template_key`, the default for unrouted clients, and code-only variables.
- **Signals unit tests:** phone rules per event, support confirmation, the guardian split, and the generator output for ALIMCO and blue_dot.
- **End to end locally:**
  - NS on Pinnacle against a stub that records requests: every ALIMCO template's DLT ID and its rendered text compared with the sheet.
  - blue_dot email, login and guardian OTP as a regression.

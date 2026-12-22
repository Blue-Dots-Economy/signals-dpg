import z from 'zod';
import { ItemLocationsArray } from '../api/item_schemas';

/**
 * Body for POST /api/v1/admin/participant.
 *
 * Tier-aware upsert. Called by aggregator-dpg / voice-dpg / any
 * integrating service to ensure a participant exists on Signals and
 * to add/update their items.
 *
 * Identity rules:
 *  - At least one of `email` or `phone_number` is required (refine).
 *  - Phone numbers are E.164.
 *
 * Consent rules:
 *  - `terms_accepted` / `privacy_accepted` are deprecated (#309): optional,
 *    accepted for backward compatibility, but ignored. Consent is recorded
 *    via the `compliance` array instead.
 *
 * Attribution:
 *  - `channel` tags the broad onboarding surface.
 *  - `source_id` is opaque to Signals.
 *
 * `item_state` is the payload written into the items table. `item_id`
 * (optional) targets a specific existing item to update — only
 * meaningful when acting_org is network_service AND the user already
 * exists; ignored otherwise.
 */

const PhoneE164 = z
  .string()
  .regex(/^\+\d{10,15}$/, 'must be E.164 (e.g. +911234567890)');

// Read-side lookup accepts the number with or without the leading "+"
// (callers often send "919876543210"). The handler canonicalizes to E.164
// (prepends "+") before matching the stored, "+"-prefixed phone_number.
const PhoneLookup = z
  .string()
  .regex(/^\+?\d{10,15}$/, 'must be digits, optionally E.164 (e.g. 919876543210 or +919876543210)');

export const UpsertParticipantRequest = z
  .object({
    email: z.email().optional(),
    phone_number: PhoneE164.optional(),
    name: z.string().min(1),
    // Age in years, stored as the `user.age` snapshot (#331). Integrating DPGs
    // derive it from the birth year and send the number (or numeric string).
    // null / '' / a non-string are treated as "not provided" (not coerced to 0),
    // so they don't spuriously trip the U18 age gate (#309). A non-empty
    // non-numeric string (e.g. "abc") still flows to coerce → NaN → .int() 400.
    age: z.preprocess(
      (v) =>
        typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')
          ? v
          : undefined,
      z.coerce.number().int().min(0).max(120).optional(),
    ),
    // `terms_accepted` / `privacy_accepted` used to sit here. Removed in #692:
    // they had been ignored since #309, but the deprecation was only a TS
    // comment — never Zod metadata — so `z.toJSONSchema` emitted them as plain
    // booleans and the rendered docs presented them as the live way to record
    // consent. A caller sending `terms_accepted: true` with no `compliance` got
    // 200 with `consent_recorded: 0` and no ledger row: a silent no-op the docs
    // invited. Removal is non-breaking — this object is not `.strict()`, so a
    // legacy caller still sending them is stripped and still gets a 200.
    //
    // Consent captured by an external channel (voice/aggregator/bulk). Each
    // entry names a consent the user accepted/declined on the channel; only
    // `value: true` is recorded (append-only ledger). Recognised keys:
    // `user_terms`, `user_privacy`, `profile_creation`. Unknown keys (e.g. a
    // future action/connect key) are ignored. Versions are derived server-side.
    compliance: z
      .array(z.object({ key: z.string().min(1), value: z.boolean() }))
      .optional(),
    channel: z.enum(['bulk', 'link', 'voice', 'self']),
    source_id: z.string().min(1).optional(),
    item_state: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'payload written to the items table. If absent OR an empty object {} ' +
        'with NO item_id, the route enters account_only mode (only the user is ' +
        'created/looked up, no item is written). If absent/empty WITH an item_id, ' +
        'that profile is targeted for a consent/DOB update without changing its fields.',
      ),
    item_id: z
      .uuid()
      .optional()
      .describe(
        'UUID. Meaningful when the user already exists AND the caller owns them — ' +
        'network_service, or the aggregator that onboarded the user (#309 activation). ' +
        'Targets that specific item for a PATCH-style update. Ignored otherwise.',
      ),
    network: z
      .string()
      .min(1)
      .optional()
      .describe(
        "network id (default: 'blue_dot'). Set when this Signals instance serves a different network.",
      ),
    domain: z
      .string()
      .min(1)
      .optional()
      .describe(
        "domain within the network (default: 'seeker'). REQUIRED when acting on behalf of a non-aggregator org (voice / network_service): it selects which default aggregator owns the participant, so the 'seeker' fallback would mis-assign a provider signup. Omitting it there returns 400 DOMAIN_REQUIRED. Aggregator callers own their own onboards and may omit it.",
      ),
    item_type: z
      .string()
      .min(1)
      .optional()
      .describe(
        "schema-typed item_type for the item (default: 'profile_1.0').",
      ),
    item_locations: ItemLocationsArray.optional().describe(
      'exact coordinates the caller already resolved for this item (e.g. an ' +
      'address the participant picked from a Places autocomplete, so the ' +
      'lat/lng is the one the geocoder returned for that exact suggestion). ' +
      'When present and non-empty these are stored as-is and the address text ' +
      'in `item_state` is NOT geocoded server-side. When absent or empty, ' +
      "Signals geocodes the item schema's primary location field from " +
      '`item_state`, which is the historical behaviour. Privacy is unaffected ' +
      'either way: if the primary location field is declared private, the ' +
      'coordinate is jittered 100-250 m before storage regardless of whether ' +
      'it was supplied here or resolved server-side.',
    ),
  })
  .refine((b) => Boolean(b.email) || Boolean(b.phone_number), {
    message: 'either email or phone_number is required',
    path: ['email'],
  });

/**
 * Ordering contract for every participant item list this API returns.
 *
 * Callers commonly read only the head of the list — the voice bot renders the
 * response into a length-capped prompt and keeps just the first N characters —
 * and a participant accumulates profiles, because a POST without `item_id`
 * inserts a new one every call. Oldest-first therefore meant the profile the
 * participant had just created was the one truncated away.
 */
export const PARTICIPANT_ITEMS_ORDER =
  'Ordered newest first by `created_at` (ties broken by `item_id`), so a caller that reads only the head of the list gets the participant\'s most recent profile.';

/** Most actions `GET /admin/participant?include_actions=true` returns per item. */
export const PARTICIPANT_ACTIONS_MAX = 100;

export const ParticipantActionSnapshot = z.object({
  action_id: z.uuid(),
  action_type: z.string(),
  action_status: z.string(),
  direction: z.enum(['sent', 'received']),
  counterparty_item: z.object({
    item_network: z.string(),
    item_domain: z.string(),
    item_type: z.string(),
    item_id: z.uuid(),
    item_instance_url: z.string(),
  }),
  remarks: z.string().nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});

export const ParticipantItemSnapshot = z.object({
  item_id: z.uuid(),
  item_network: z.string(),
  item_domain: z.string(),
  item_type: z.string(),
  // Present on the upsert response so callers can tell live vs draft. Optional
  // because it's shared with the upsert response; both the upsert and GET
  // readers populate it.
  lifecycle_status: z.string().optional(),
  // Whether this specific profile has profile_creation consent recorded.
  // Optional because the upsert response doesn't populate it (only GET does).
  profile_consent_accepted: z.boolean().optional(),
  item_state: z.record(z.string(), z.unknown()),
  item_locations: ItemLocationsArray,
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});

export const ParticipantItemWithActionsSnapshot = ParticipantItemSnapshot.extend({
  actions: z.array(ParticipantActionSnapshot).optional(),
  actions_truncated: z.literal(true).optional(),
});

export const UpsertParticipantResponse = z.object({
  user_id: z.string(),
  user_existed: z.boolean(),
  owned_elsewhere: z.boolean(),
  onboarded_at: z.iso.datetime().nullable(),
  items: z.array(ParticipantItemSnapshot).describe(PARTICIPANT_ITEMS_ORDER),
  // Number of consent_record rows written this call (#309). Optional so the
  // rejected / owned-elsewhere branches can omit it.
  consent_recorded: z.number().int().optional(),
  // Who owns this participant (#640, SS-3). Exposed because the owner is no
  // longer implicitly the acting org: a `voice` or `network_service` caller now
  // resolves the instance's default aggregator instead, and gets null when no
  // single default is nominated. Without these fields an integrating DPG could
  // not tell whether the participant it just onboarded is owned by itself, by a
  // default aggregator, or by nobody — and could not detect the change at all.
  // Optional so the rejected / owned-elsewhere branches can omit them.
  onboarded_by_org_id: z.string().nullable().optional(),
  onboarded_by_default: z.boolean().optional(),
});

export const GetParticipantRequest = z
  .object({
    email: z.email().optional(),
    phone_number: PhoneLookup.optional(),
    /**
     * Which network's consent documents to compare accepted versions against
     * (#692). Optional: an instance that serves exactly one network defaults to
     * it, which is every deployment today. Required only on a multi-network
     * instance, where there is no single `current_version` to compare against —
     * `SERVED_DOMAINS` may carry bindings for more than one network (see
     * `docs/operations/secrets.md`).
     */
    network: z.string().min(1).optional(),
    include_actions: z.enum(['true', 'false']).transform((v) => v === 'true').optional().default(false),
  })
  .refine((q) => Boolean(q.email) || Boolean(q.phone_number), {
    message: 'either email or phone_number is required',
    path: ['email'],
  });

/**
 * Keys reported in the GET response's `compliance` array (#692).
 *
 * `user_terms` / `user_privacy` mirror the keys `POST /admin/participant`
 * accepts, so the same vocabulary describes a consent on the way in and on the
 * way out. `has_age` is reported alongside them because it is part of the same
 * compliance picture — it decides whether the adult or minor document set
 * applies — even though it is not an accepted consent and is not a key the POST
 * recognises.
 *
 * `profile_creation` is deliberately absent: it is item-level, and is reported
 * per item as `ParticipantItemSnapshot.profile_consent_accepted`.
 */
export const ParticipantComplianceKeySchema = z.enum([
  'user_terms',
  'user_privacy',
  'has_age',
]);

/**
 * One reported compliance point. Same `{key, value}` shape the POST body's
 * `compliance` array uses (#692) — the GET previously answered with a
 * differently-named object (`user_consent: {terms_accepted, …}`), so one
 * concept had two spellings and two shapes.
 *
 * `value` is version-scoped: `true` only when a consent row exists at the
 * document version this instance currently serves. See `readCompliance` in
 * `participant_read.ts`.
 */
export const ParticipantComplianceEntry = z.object({
  key: ParticipantComplianceKeySchema,
  value: z.boolean(),
});

export const GetParticipantResponse = z.object({
  user_id: z.string().nullable(),
  /**
   * Always present and always carries an entry for every key, so a caller never
   * has to distinguish "false" from "key absent" — including the
   * user-not-found and aggregator-not-entitled branches, which report all
   * `false`.
   */
  compliance: z.array(ParticipantComplianceEntry),
  items: z.array(ParticipantItemWithActionsSnapshot).describe(PARTICIPANT_ITEMS_ORDER),
});

export type UpsertParticipantRequest = z.infer<typeof UpsertParticipantRequest>;
export type UpsertParticipantResponse = z.infer<typeof UpsertParticipantResponse>;
export type ParticipantItemSnapshot = z.infer<typeof ParticipantItemSnapshot>;
export type GetParticipantRequest = z.infer<typeof GetParticipantRequest>;
export type GetParticipantResponse = z.infer<typeof GetParticipantResponse>;
export type ParticipantComplianceKey = z.infer<typeof ParticipantComplianceKeySchema>;
export type ParticipantComplianceEntry = z.infer<typeof ParticipantComplianceEntry>;
export type ParticipantActionSnapshot = z.infer<typeof ParticipantActionSnapshot>;

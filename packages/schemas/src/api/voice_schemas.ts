import { z } from 'zod';

/** The calls a voice bot makes for a caller (`/api/v1/voice`). */

/** Listed results per call: a bot reads them aloud, and platforms cut long answers. */
export const VOICE_RESULTS_DEFAULT = 5;
export const VOICE_RESULTS_MAX = 10;

/** Every refusal a voice route can answer with 200: the caller can act on it. */
export const VoiceRefusal = z.object({
  ok: z.literal(false),
  code: z.string().describe('What went wrong, for the bot to branch on.'),
  message: z.string().describe('Plain English, safe to say aloud.'),
  next_step: z.string().optional().describe('What the bot should do next.'),
});

/** The one 200 body of every voice route. */
export const voiceAnswer = <T extends z.ZodType>(data: T) =>
  z.union([z.object({ ok: z.literal(true), data }), VoiceRefusal]);

export const ReadVoiceCallerQuery = z.object({
  caller_phone: z
    .string()
    .optional()
    .describe('The number on the call, with its country code, when the platform cannot send the `X-Caller-Phone` header.'),
  include: z.enum(['requests']).optional().describe("`requests` adds the requests on the caller's profiles."),
  fields: z
    .string()
    .max(1000)
    .optional()
    .describe('Comma-separated profile fields to keep in `details`. Every field when left out.'),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(VOICE_RESULTS_MAX)
    .default(VOICE_RESULTS_DEFAULT)
    .describe('How many profiles, and how many requests, to return.'),
});
export type ReadVoiceCallerQuery = z.infer<typeof ReadVoiceCallerQuery>;

export const VoiceProfileAbility = z.enum(['edit', 'pause', 'unpause', 'start_request', 'answer_request']);
export type VoiceProfileAbility = z.infer<typeof VoiceProfileAbility>;

export const VoiceProfileNeed = z.enum([
  'AGE_REQUIRED',
  'CONSENT_REQUIRED',
  'OWNER_ACTION_NEEDED',
  'PROFILE_NOT_LIVE',
]);
export type VoiceProfileNeed = z.infer<typeof VoiceProfileNeed>;

const VoiceStartableAction = z.object({
  action_type: z.string(),
  to_network: z.string(),
  to_domain: z.string(),
  shares_contact: z
    .boolean()
    .describe('Contact details are shared once the request is accepted, so the caller must agree to that first.'),
  fields: z
    .array(
      z.object({
        name: z.string(),
        type: z.string().optional(),
        format: z.string().optional(),
        options: z.array(z.string()).optional(),
        required: z.boolean(),
      }),
    )
    .describe('What to ask the caller for.'),
});
export type VoiceStartableAction = z.infer<typeof VoiceStartableAction>;

const VoiceCallerProfile = z.object({
  item_id: z.uuid(),
  network: z.string(),
  domain: z.string(),
  item_type: z.string(),
  relation: z.enum(['owner', 'contact']).describe('`owner`: the caller owns it. `contact`: it names the caller.'),
  status: z.string(),
  consent_given: z.boolean().describe('Consent for this profile is on file at the current version.'),
  details: z.record(z.string(), z.unknown()).describe('The profile, without phone numbers or email addresses.'),
  can: z.array(VoiceProfileAbility).describe('What the caller can do with it now.'),
  needs: z.array(VoiceProfileNeed).describe('What stands in the way of starting or answering a request.'),
  actions: z.array(VoiceStartableAction).describe('The kinds of request this profile can start.'),
});

const VoiceCallerRequest = z.object({
  action_id: z.uuid(),
  action_type: z.string(),
  status: z.string(),
  direction: z.enum(['sent', 'received']),
  item_id: z.uuid().describe("The caller's profile."),
  other_party: z.object({
    item_id: z.uuid(),
    domain: z.string(),
    name: z.string().nullable().describe('Null while the network keeps it hidden.'),
    details: z.record(z.string(), z.unknown()),
  }),
  allowed_statuses: z.array(z.enum(['accepted', 'rejected', 'cancelled'])).describe('What the caller can change it to now.'),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export type VoiceCallerRequest = z.infer<typeof VoiceCallerRequest>;

export const VoiceCallerData = z.object({
  caller: z.object({
    has_account: z.boolean(),
    name: z.string().nullable(),
    has_age: z.boolean(),
    consents: z
      .array(z.object({ network: z.string(), platform_terms: z.boolean(), privacy: z.boolean() }))
      .describe('Whether each is on file at the current version.'),
  }),
  profiles: z.array(VoiceCallerProfile).describe('Newest first.'),
  more_profiles: z.boolean(),
  requests: z.array(VoiceCallerRequest).optional().describe('Open ones first, then the latest changed.'),
  more_requests: z.boolean().optional(),
});
export type VoiceCallerData = z.infer<typeof VoiceCallerData>;

export const ReadVoiceCallerResponse = voiceAnswer(VoiceCallerData);

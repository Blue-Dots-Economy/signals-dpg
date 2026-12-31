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
  include: z
    .enum(['requests', 'matches', 'requests,matches'])
    .optional()
    .describe(
      "`requests` adds the requests on the caller's profiles, `matches` the top listings for their newest profile that can start one.",
    ),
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
  missing_fields: z.array(z.string()).describe('Fields a draft still needs before it can go live.'),
  actions: z.array(VoiceStartableAction).describe('The kinds of request this profile can start.'),
});

export const VoiceRequestStatus = z.enum(['accepted', 'rejected', 'cancelled']);
export type VoiceRequestStatus = z.infer<typeof VoiceRequestStatus>;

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
  details: z.record(z.string(), z.unknown()).describe('What was sent with the request, for example an interview time.'),
  allowed_statuses: z.array(VoiceRequestStatus).describe('What the caller can change it to now.'),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export type VoiceCallerRequest = z.infer<typeof VoiceCallerRequest>;

const VoiceListing = z.object({
  item_id: z.uuid(),
  network: z.string(),
  domain: z.string(),
  item_type: z.string(),
  name: z.string().nullable().describe('Null when the network keeps it hidden.'),
  details: z.record(z.string(), z.unknown()).describe("The network's own short summary of the listing, or the `fields` asked for."),
});
export type VoiceListing = z.infer<typeof VoiceListing>;

export const VoiceSearchData = z.object({
  matched_to_profile: z
    .boolean()
    .describe('The listings are ordered by how well they fit the profile. When false, do not call them matches.'),
  listings: z.array(VoiceListing),
});
export type VoiceSearchData = z.infer<typeof VoiceSearchData>;

export const SearchVoiceListingsBody = z
  .object({
    caller_phone: z
      .string()
      .optional()
      .describe('The number on the call, with its country code, when the platform cannot send the `X-Caller-Phone` header.'),
    item_id: z.uuid().optional().describe("One of the caller's profiles, to find listings for."),
    q: z.string().trim().min(1).max(500).optional().describe('What to look for, in words.'),
    network: z.string().optional(),
    domain: z.string().optional().describe('The kind of listing. Needed only when there is more than one to choose from.'),
    item_type: z.string().optional(),
    fields: z
      .string()
      .max(1000)
      .optional()
      .describe('Comma-separated listing fields to return in `details` instead of the short summary.'),
    limit: z.number().int().min(1).max(VOICE_RESULTS_MAX).default(VOICE_RESULTS_DEFAULT),
  })
  .refine((body) => body.item_id !== undefined || body.q !== undefined, {
    message: "send item_id (one of the caller's profiles), q (what to look for), or both",
    path: ['q'],
  });
export type SearchVoiceListingsBody = z.infer<typeof SearchVoiceListingsBody>;

export const SearchVoiceListingsResponse = voiceAnswer(VoiceSearchData);

const VoiceMatches = z
  .array(VoiceSearchData.extend({ item_id: z.uuid().describe('The profile they were found for.'), domain: z.string() }))
  .nullable()
  .optional()
  .describe('One entry for each kind of listing. Empty when no profile can start a request; null when the search failed.');
export type VoiceMatches = z.infer<typeof VoiceMatches>;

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
  matches: VoiceMatches,
});
export type VoiceCallerData = z.infer<typeof VoiceCallerData>;

export const ReadVoiceCallerResponse = voiceAnswer(VoiceCallerData);

const callFields = {
  caller_phone: z
    .string()
    .optional()
    .describe('The number on the call, with its country code, when the platform cannot send the `X-Caller-Phone` header.'),
  call_id: z
    .string()
    .optional()
    .describe("The platform's id for this call, when it cannot send the `X-Call-Id` header."),
};

export const VoiceConsent = z.enum(['platform_terms', 'privacy', 'profile_creation']);
export type VoiceConsent = z.infer<typeof VoiceConsent>;

/** What the person on the call said about themselves. Never about anyone else. */
export const VoiceCallerDetails = z.object({
  name: z.string().trim().min(1).max(200).optional().describe('Kept only when no name is on file.'),
  age: z.number().int().min(1).max(120).optional().describe('In years.'),
  consents: z
    .array(VoiceConsent)
    .max(3)
    .optional()
    .describe('What the caller agreed to on this call. The server records the current version of each document.'),
});
export type VoiceCallerDetails = z.infer<typeof VoiceCallerDetails>;

const callerDetails = VoiceCallerDetails.optional().describe(
  'What the caller said about themselves. It is saved first, and stays saved when the rest is refused.',
);
const profileDetails = z.record(z.string(), z.unknown());
const keepFields = z
  .string()
  .max(1000)
  .optional()
  .describe('Comma-separated profile fields to return in `details`. Every field when left out.');

export const CreateVoiceProfileBody = z.object({
  ...callFields,
  caller: callerDetails,
  network: z.string().optional(),
  domain: z.string().optional().describe('The kind of profile. Needed only when there is more than one to choose from.'),
  item_type: z.string().optional(),
  details: profileDetails.describe(
    "The profile's fields. The caller's own number is filled in where the network keeps the profile's phone, unless another is sent.",
  ),
  include: z.literal('matches').optional().describe('Adds the top listings for the new profile.'),
  fields: keepFields,
  limit: z.number().int().min(1).max(VOICE_RESULTS_MAX).default(VOICE_RESULTS_DEFAULT).describe('How many matches of each kind.'),
});
export type CreateVoiceProfileBody = z.infer<typeof CreateVoiceProfileBody>;

export const UpdateVoiceProfileBody = z
  .object({
    ...callFields,
    caller: callerDetails,
    details: profileDetails.optional().describe('Only the fields to change. The others stay as they are.'),
    fields: keepFields,
  })
  .refine((body) => body.caller !== undefined || Object.keys(body.details ?? {}).length > 0, {
    message: 'send details (the fields to change), caller, or both',
    path: ['details'],
  });
export type UpdateVoiceProfileBody = z.infer<typeof UpdateVoiceProfileBody>;

export const ChangeVoiceProfileStatusBody = z.object({
  ...callFields,
  status: z.enum(['pause', 'unpause']),
});
export type ChangeVoiceProfileStatusBody = z.infer<typeof ChangeVoiceProfileStatusBody>;

export const VoiceProfileParams = z.object({ item_id: z.string() });

export const VoiceProfileData = z.object({
  profile: VoiceCallerProfile,
  message: z.string().optional().describe('Something the caller should know about the result, safe to say aloud.'),
  matches: VoiceMatches,
});
export type VoiceProfileData = z.infer<typeof VoiceProfileData>;

export const VoiceProfileResponse = voiceAnswer(VoiceProfileData);

const requestFields = {
  ...callFields,
  caller: VoiceCallerDetails.extend({
    consents: z.array(VoiceConsent.exclude(['profile_creation'])).max(2).optional(),
  })
    .optional()
    .describe('What the caller said about themselves. It is saved first, and stays saved when the rest is refused.'),
  share_contact: z
    .boolean()
    .optional()
    .describe('True once the caller agreed to the statement read to them. Without it the refusal holds the statement.'),
};

export const CreateVoiceRequestBody = z.object({
  ...requestFields,
  item_id: z.uuid().describe("The caller's profile the request is from."),
  listing_id: z.uuid().describe('The listing it is for.'),
  action_type: z.string().optional().describe('Needed only when there is more than one kind to choose from.'),
  details: z.record(z.string(), z.unknown()).default({}).describe('The fields this kind of request asks for.'),
});
export type CreateVoiceRequestBody = z.infer<typeof CreateVoiceRequestBody>;

export const ChangeVoiceRequestStatusBody = z.object({ ...requestFields, status: VoiceRequestStatus });
export type ChangeVoiceRequestStatusBody = z.infer<typeof ChangeVoiceRequestStatusBody>;

export const VoiceRequestParams = z.object({ action_id: z.string() });

export const VoiceRequestData = z.object({ request: VoiceCallerRequest });
export type VoiceRequestData = z.infer<typeof VoiceRequestData>;

export const VoiceRequestResponse = voiceAnswer(VoiceRequestData);

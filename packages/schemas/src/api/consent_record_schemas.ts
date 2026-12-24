import { z } from 'zod';
import { BulkItemErrorSchema, BulkSummarySchema } from './bulk_schemas';
import { ProblemDetails } from './problem';

/**
 * The consent-records resource (`/api/v1/consent-records`): one insert-only
 * ledger of consent given and withdrawn. The server picks the document
 * variant, the actor and who gave it; the caller says which version it showed.
 */

/** Categories a caller may record. The declarations are written by the guardian sign-off only. */
export const RecordableConsentCategory = z.enum(['platform_terms', 'privacy', 'profile_creation', 'action']);
export type RecordableConsentCategory = z.infer<typeof RecordableConsentCategory>;

/** Every category a read can return. */
export const ConsentRecordCategory = z.enum([
  'platform_terms',
  'privacy',
  'profile_creation',
  'action',
  'guardian_declaration',
  'adult_declaration',
]);
export type ConsentRecordCategory = z.infer<typeof ConsentRecordCategory>;

export const ConsentRecordDecision = z.enum(['given', 'withdrawn']);
export const ConsentRecordChannel = z.enum(['self', 'link', 'bulk', 'voice']);
export const ConsentRecordStage = z.enum(['initiate', 'accept']);

export const CreateConsentRecordBody = z
  .object({
    account_id: z.uuid().optional().describe('Required for an org caller. A signed-in person records for their own account.'),
    network: z.string().min(1),
    brand: z.string().min(1).optional().describe('Must be a brand configured for the network.'),
    category: RecordableConsentCategory,
    item_id: z.uuid().optional().describe('The profile, for profile_creation; the source profile, for action.'),
    action_id: z.uuid().optional().describe('The action, for an action consent at the accept stage.'),
    action_type: z.string().min(1).optional().describe('Required for action.'),
    stage: ConsentRecordStage.optional().describe('Required for action.'),
    decision: ConsentRecordDecision.default('given'),
    version: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Required when given: the document version the person was shown, which must be the current one. A withdrawal withdraws the version held.'),
    channel: ConsentRecordChannel.optional().describe('How it was collected. A signed-in person is always self.'),
  })
  .strict();
export type CreateConsentRecordBody = z.infer<typeof CreateConsentRecordBody>;

/** An object records one consent (`201`); an array of up to 100 answers `200` with a result per entry. */
export const CreateConsentRecordsBody = z.union([
  CreateConsentRecordBody,
  z.array(z.unknown()).min(1).max(100),
]);
export type CreateConsentRecordsBody = z.infer<typeof CreateConsentRecordsBody>;

export const ConsentRecord = z.object({
  consent_record_id: z.uuid(),
  account_id: z.uuid(),
  network: z.string(),
  brand: z.string().nullable(),
  category: ConsentRecordCategory,
  item_id: z.uuid().nullable(),
  action_id: z.uuid().nullable(),
  action_type: z.string().nullable(),
  stage: ConsentRecordStage.nullable(),
  decision: ConsentRecordDecision,
  version: z.number().int(),
  variant: z.enum(['adult', 'u18']).nullable(),
  given_by: z.enum(['self', 'guardian']),
  actor: z.string().nullable().describe('account:<uuid> or service:<client_id>; null on rows recorded before it was kept.'),
  on_behalf_org_id: z.string().nullable(),
  channel: ConsentRecordChannel.nullable(),
  is_current: z
    .boolean()
    .describe("This row is the latest for its key, is given, and its version is today's current version."),
  recorded_at: z.iso.datetime({ offset: true }),
});
export type ConsentRecord = z.infer<typeof ConsentRecord>;

/** A record just created: `message` says why a given profile consent left the profile a draft. */
export const CreatedConsentRecord = ConsentRecord.extend({ message: z.string().optional() });
export type CreatedConsentRecord = z.infer<typeof CreatedConsentRecord>;

/** 409 `consent_version_stale` names the current version. */
export const ConsentProblemResponse = ProblemDetails.extend({ current_version: z.number().int().optional() });

const ConsentBatchError = BulkItemErrorSchema.extend({
  code: z.string(),
  current_version: z.number().int().optional(),
});

export const CreatedConsentRecordsBatch = z.object({
  results: z.array(
    z.union([
      z.object({ index: z.number().int().nonnegative(), status: z.literal('success') }).extend(CreatedConsentRecord.shape),
      ConsentBatchError,
    ]),
  ),
  summary: BulkSummarySchema,
});
export type CreatedConsentRecordsBatch = z.infer<typeof CreatedConsentRecordsBatch>;

export const ConsentRecordParams = z.object({ consent_record_id: z.uuid() });
export type ConsentRecordParams = z.infer<typeof ConsentRecordParams>;

const categoryList = z
  .string()
  .transform((s) => s.split(',').map((v) => v.trim()).filter((v) => v.length > 0))
  .pipe(z.array(ConsentRecordCategory).min(1));

export const ListConsentRecordsQuery = z.object({
  account_id: z.uuid().optional(),
  item_id: z.uuid().optional(),
  action_id: z.uuid().optional(),
  network: z.string().min(1).optional(),
  category: categoryList.optional().describe('Comma-separated categories.'),
  given_by: z.enum(['self', 'guardian']).optional(),
  latest: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional()
    .describe('true: only the latest row per key, the effective state.'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(1024).optional().describe('`next_cursor` of the previous page.'),
});
export type ListConsentRecordsQuery = z.infer<typeof ListConsentRecordsQuery>;

export const ConsentRecordList = z.object({
  data: z.array(ConsentRecord),
  next_cursor: z.string().optional().describe('Absent on the last page.'),
});
export type ConsentRecordList = z.infer<typeof ConsentRecordList>;

/** One statement the guardian signs off for a minor's profile. */
export const GuardianStatement = z
  .object({
    category: z.enum(['profile_creation', 'action']),
    version: z.number().int().min(1).describe('The document version the guardian was shown; it must be the current one.'),
    action_type: z.string().min(1).optional(),
    stage: ConsentRecordStage.optional(),
    action_id: z.uuid().optional().describe('The action, for the accept stage.'),
  })
  .strict();
export type GuardianStatement = z.infer<typeof GuardianStatement>;

/** `POST /guardian-sign-offs` (G1). */
export const CreateGuardianSignOffBody = z
  .object({
    item_id: z.uuid().describe("The minor's profile the signed-in guardian account owns."),
    network: z.string().min(1),
    brand: z.string().min(1).optional(),
    statements: z.array(GuardianStatement).min(1).max(10),
  })
  .strict();
export type CreateGuardianSignOffBody = z.infer<typeof CreateGuardianSignOffBody>;

export const GuardianSignOff = z.object({
  item_id: z.uuid(),
  records: z.array(ConsentRecord).describe('Every record written, in order: the declarations and documents, then each statement.'),
  message: z.string().optional().describe('Why the profile stayed a draft, when a limit kept it back.'),
});
export type GuardianSignOff = z.infer<typeof GuardianSignOff>;

import z from 'zod';

const EffectiveFrom = z.string().min(1); // ISO date string; content, not validated as date in v1

const ContentVersion = z.object({
  version: z.number().int().min(1),
  title: z.string().min(1),
  content: z.string().min(1),
  effective_from: EffectiveFrom,
});

const StatementVersion = z.object({
  version: z.number().int().min(1),
  statement: z.string().trim().min(1).max(1000),
  effective_from: EffectiveFrom,
});

function documentWith<T extends z.ZodTypeAny>(versionSchema: T) {
  return z
    .object({
      current_version: z.number().int().min(1),
      versions: z.array(versionSchema).min(1),
    })
    .superRefine((doc, ctx) => {
      const nums = doc.versions.map((v) => (v as { version: number }).version);
      if (new Set(nums).size !== nums.length) {
        ctx.addIssue({ code: 'custom', message: 'version ints must be unique within a document' });
      }
      if (!nums.includes(doc.current_version)) {
        ctx.addIssue({ code: 'custom', message: `current_version ${doc.current_version} is not present in versions` });
      }
    });
}

// An exchange stage may carry a full notice the user reads before ticking:
// `title` and markdown `content`, with `statement` as the tick-box label.
const ExchangeStatementVersion = StatementVersion.extend({
  title: z.string().trim().min(1).optional(),
  content: z.string().trim().min(1).optional(),
}).refine((v) => (v.title === undefined) === (v.content === undefined), {
  message: 'title and content go together',
});

const ContentDocument = documentWith(ContentVersion);
const StatementDocument = documentWith(StatementVersion);
const ExchangeStatementDocument = documentWith(ExchangeStatementVersion);

// The exchange statements are for actions between Blue Dots exchanges; a
// config without them cannot take part in those (CONSENT_VERSION_UNCONFIGURED).
const ActionStages = z.object({
  initiate: StatementDocument,
  accept: StatementDocument,
  exchange_initiate: ExchangeStatementDocument.optional(),
  exchange_accept: ExchangeStatementDocument.optional(),
});

// U18 (minor) document set, versioned separately and never aliased to the
// adult `documents`. guardian_declaration (the ward's attestation that the
// named guardian is genuine) exists only in this set.
const U18Documents = z.object({
  terms: ContentDocument,
  privacy: ContentDocument,
  profile_creation: StatementDocument,
  guardian_declaration: StatementDocument,
});

// Brand override: every U18 document optional (mirrors the adult partial).
const PartialU18Documents = z.object({
  terms: ContentDocument.optional(),
  privacy: ContentDocument.optional(),
  profile_creation: StatementDocument.optional(),
  guardian_declaration: StatementDocument.optional(),
});

export const ConsentConfigSchema = z.object({
  documents: z.object({
    terms: ContentDocument,
    privacy: ContentDocument,
    profile_creation: StatementDocument,
  }),
  actions: z.record(z.string().min(1), ActionStages).optional(),
  u18_documents: U18Documents.optional(),
});

// Brand overrides are a partial document set. Built explicitly because Zod 4
// has no `.deepPartial()`.
export const PartialConsentConfigSchema = z.object({
  documents: z
    .object({
      terms: ContentDocument.optional(),
      privacy: ContentDocument.optional(),
      profile_creation: StatementDocument.optional(),
    })
    .optional(),
  actions: z.record(z.string().min(1), ActionStages).optional(),
  u18_documents: PartialU18Documents.optional(),
});

export type ConsentConfigDocument = z.infer<typeof ConsentConfigSchema>;
export type PartialConsentConfig = z.infer<typeof PartialConsentConfigSchema>;
export type ConsentDocumentVersions = z.infer<typeof ContentDocument>;

export function parseConsentConfigDocument(input: unknown): ConsentConfigDocument {
  return ConsentConfigSchema.parse(input);
}

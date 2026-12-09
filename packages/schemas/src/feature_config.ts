import z from 'zod';

const PLAIN_FIELD_NAME = /^[A-Za-z0-9_-]+$/;

const FieldNameSchema = z
  .string()
  .regex(PLAIN_FIELD_NAME, 'verification field names may contain only letters, digits, "_" and "-"');

const VerificationOnSchema = z
  .object({
    enabled: z.literal(true),
    level: z.literal('verification').default('verification'),
    bulk_upload_confirmation: z.enum(['mandatory', 'optional']).default('mandatory'),
    fields: z
      .object({
        required: z.array(FieldNameSchema).min(1, 'verification needs at least one required field'),
        optional: z.array(FieldNameSchema).default([]),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const required = new Set(value.fields.required);
    for (const field of value.fields.optional) {
      if (required.has(field)) {
        ctx.addIssue({ code: 'custom', message: `field "${field}" is both required and optional`, path: ['fields', 'optional'] });
      }
    }
  });

const VerificationOffSchema = z.object({ enabled: z.literal(false) }).strict();

export const VerificationSettingsSchema = z.union([VerificationOnSchema, VerificationOffSchema]);

export const DomainFeatureConfigSchema = z
  .object({ verification: VerificationSettingsSchema.optional() })
  .strict();

export const FeatureConfigSchema = z
  .object({ domains: z.record(z.string(), DomainFeatureConfigSchema) })
  .strict();

export type VerificationSettings = z.infer<typeof VerificationSettingsSchema>;
export type EnabledVerificationSettings = z.infer<typeof VerificationOnSchema>;
export type FeatureConfig = z.infer<typeof FeatureConfigSchema>;

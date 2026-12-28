import z from 'zod';
import { ExchangeContactSchema } from './action_schemas';

export const BulkItemErrorSchema = z.object({
  index: z.number().int().nonnegative(),
  status: z.literal('error'),
  error: z.string().min(1),
  message: z.string(),
  /** Per-field messages, keyed by dotted path, when the item failed a schema check. */
  fields: z.record(z.string(), z.string()).optional(),
  /** Masked guardian contact, on GUARDIAN_OTP_REQUIRED. */
  sent_to: z.string().optional(),
});

export const BulkSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

/** Build a `{ results, summary }` envelope schema for a given success shape. */
function bulkEnvelope<T extends z.ZodRawShape>(successFields: T) {
  const success = z
    .object({
      index: z.number().int().nonnegative(),
      status: z.literal('success'),
    })
    .extend(successFields);
  return z.object({
    results: z.array(z.union([success, BulkItemErrorSchema])),
    summary: BulkSummarySchema,
  });
}

export const BulkPerformActionResponseSchema = bulkEnvelope({
  action_id: z.string(),
  action_type: z.string(),
  action_status: z.string(),
  update_count: z.number().int().nonnegative(),
  source_item_id: z.string(),
  target_item_id: z.string(),
  // Only on an action on another exchange's record, only to the Exchange
  // Adapter, which removes it before answering the app.
  exchange: z
    .object({ peer: z.string(), request: z.record(z.string(), z.unknown()) })
    .optional(),
});

/**
 * What the Exchange Adapter sends on to the other exchange after an
 * update-status (C114). Only on a call with the Adapter's token; the Adapter
 * removes it before answering the app.
 */
export const ExchangeStatusBlockSchema = z.object({
  peer: z.string(),
  kind: z.enum(['status', 'cancel', 'contact']),
  action_id: z.string(),
  action_status: z.string().optional(),
  update_count: z.number().int().nonnegative().optional(),
  contact: ExchangeContactSchema.optional(),
});

export const BulkUpdateActionStatusResponseSchema = bulkEnvelope({
  action_id: z.string(),
  action_type: z.string(),
  action_status: z.string(),
  update_count: z.number().int().nonnegative(),
  exchange: ExchangeStatusBlockSchema.optional(),
});

/** Request-level (non-array / empty / over-limit) error body. */
export const BulkRequestErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
});

import z from '@dpg/schemas';
/** Route `headers` schema: documents the header and keeps every other header. */
export const IdempotencyHeaders = z.looseObject({
  'idempotency-key': z
    .string()
    .optional()
    .meta({ description: 'Retry key for this create; same key and body replays the first response for 24 h.' }),
});

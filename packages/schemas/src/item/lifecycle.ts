import { z } from 'zod';

export const ItemLifecycleBody = z.object({
  item_id: z.uuid(),
  action: z.enum(['pause', 'unpause', 'retire']),
});

/** `POST /api/v1/item/lifecycle` pauses and unpauses only, so it never answers `retired`. */
export const ItemLifecycleResponse = z.object({
  item_id: z.uuid(),
  lifecycle_status: z.enum(['draft', 'live', 'paused']),
});

export type ItemLifecycleBody = z.infer<typeof ItemLifecycleBody>;
export type ItemLifecycleResponse = z.infer<typeof ItemLifecycleResponse>;

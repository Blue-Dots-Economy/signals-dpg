import { z } from 'zod';

/** `POST /api/v1/item/custodian`: hand one profile to another custodian org. */
export const MoveCustodianBody = z.object({
  item_network: z.string().min(1),
  item_domain: z.string().min(1),
  item_type: z.string().min(1),
  item_id: z.uuid(),
  to_org_id: z.string().min(1),
});

export const MoveCustodianResponse = z.object({
  item_id: z.uuid(),
  from_org_id: z.string().nullable(),
  to_org_id: z.string(),
  /** `false` when the profile was already with `to_org_id`: nothing was written. */
  changed: z.boolean(),
});

export type MoveCustodianBody = z.infer<typeof MoveCustodianBody>;
export type MoveCustodianResponse = z.infer<typeof MoveCustodianResponse>;

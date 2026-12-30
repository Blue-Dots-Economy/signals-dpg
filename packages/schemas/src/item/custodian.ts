import { z } from 'zod';

/** The profile to move, by its full key, and the org that takes it (`moveCustodian`). */
export const MoveCustodianBody = z.object({
  item_network: z.string().min(1),
  item_domain: z.string().min(1),
  item_type: z.string().min(1),
  item_id: z.uuid(),
  to_org_id: z.uuid(),
  to_coordinator_id: z.uuid(),
});

/** `POST /items/{item_id}/custodian`: the aggregator's organisation and the coordinator in it who takes over. */
export const ItemCustodianBody = z.object({ org_id: z.uuid(), coordinator_id: z.uuid() });

export const MoveCustodianResponse = z.object({
  item_id: z.uuid(),
  from_org_id: z.string().nullable(),
  to_org_id: z.string(),
  /** `false` when the profile was already with `to_org_id`: nothing was written. */
  changed: z.boolean(),
});

export type MoveCustodianBody = z.infer<typeof MoveCustodianBody>;
export type MoveCustodianResponse = z.infer<typeof MoveCustodianResponse>;
export type ItemCustodianBody = z.infer<typeof ItemCustodianBody>;

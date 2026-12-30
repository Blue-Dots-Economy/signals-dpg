import z from '@dpg/schemas';

import { isAccountId } from '@/utils/account_id';

const NewIdsSchema = z.object({
  aggregator_org_id: z.string().refine(isAccountId),
  aggregator_coordinator_id: z.string().refine(isAccountId),
});

/**
 * The aggregator-dpg organisation and coordinator an old aggregator
 * `organization` row stands for, from its `metadata` text; null when the row
 * does not name both. An old id stood for one coordinator, so an organisation
 * without its coordinator is not enough. Never log the metadata. Goes with #1270.
 */
export function newIdsOf(metadata: string | null): { org_id: string; coordinator_id: string } | null {
  if (metadata === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(metadata);
  } catch {
    return null;
  }
  const ids = NewIdsSchema.safeParse(value);
  return ids.success
    ? { org_id: ids.data.aggregator_org_id, coordinator_id: ids.data.aggregator_coordinator_id }
    : null;
}

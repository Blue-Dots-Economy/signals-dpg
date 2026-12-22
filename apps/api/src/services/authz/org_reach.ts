import z from '@dpg/schemas';
import type { FastifyBaseLogger } from 'fastify';
import { queryOpa } from './opa_client';

export type OrgReach =
  | { kind: 'reach'; via: 'custodian' | 'ancestor' }
  | { kind: 'no_reach' }
  | { kind: 'unavailable'; reason: string };

export interface OrgReachInput {
  callerOrgId: string;
  custodianOrgId: string;
}

// Signals stores an org id as `org_<uuid>` (POST /admin/aggregator/upsert);
// older rows may hold a bare uuid. Both are safe as one URL path segment.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const OrgIdSchema = z.string().regex(new RegExp(`^(org_)?${UUID}$`, 'i'));

// A missing `result` means the org is not in the tree, or no bundle is loaded yet.
const OrgNodeResponseSchema = z.object({ result: z.unknown().optional() });

const OrgNodeSchema = z.object({
  parent: z.string().nullable(),
  type: z.string(),
  ancestors: z.array(z.string()),
});

/**
 * Whether the caller's org is the custodian or above it in the org tree that
 * aggregator-dpg's OPA bundle carries. Never throws. `unavailable` must be
 * treated as no reach (a route may answer 503).
 */
export async function checkOrgReach(
  input: OrgReachInput,
  log: FastifyBaseLogger,
): Promise<OrgReach> {
  if (input.callerOrgId === input.custodianOrgId) {
    return { kind: 'reach', via: 'custodian' };
  }
  // The custodian id becomes a URL path segment; anything but an org id is refused.
  if (
    !OrgIdSchema.safeParse(input.callerOrgId).success ||
    !OrgIdSchema.safeParse(input.custodianOrgId).success
  ) {
    return { kind: 'no_reach' };
  }

  const logContext = { custodian_org_id: input.custodianOrgId, caller_org_id: input.callerOrgId };
  const reply = await queryOpa(
    {
      method: 'GET',
      path: `/v1/data/org_tree/${encodeURIComponent(input.custodianOrgId)}`,
      logPrefix: 'org_reach',
      logContext,
    },
    log,
  );
  if (reply.kind === 'unavailable') return reply;

  const envelope = OrgNodeResponseSchema.safeParse(reply.body);
  if (!envelope.success || envelope.data.result === undefined) {
    log.error(logContext, 'org_reach_unknown_org');
    return { kind: 'unavailable', reason: 'org not in tree' };
  }
  const node = OrgNodeSchema.safeParse(envelope.data.result);
  if (!node.success) {
    log.error(logContext, 'org_reach_malformed');
    return { kind: 'unavailable', reason: 'malformed result' };
  }
  return node.data.ancestors.includes(input.callerOrgId)
    ? { kind: 'reach', via: 'ancestor' }
    : { kind: 'no_reach' };
}

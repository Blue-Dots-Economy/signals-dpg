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

/** The `unavailable` reason for an org the tree does not list (or no bundle yet). */
export const ORG_NOT_IN_TREE = 'org not in tree';

const OrgIdSchema = z.uuid();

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
  // The custodian id becomes a URL path segment; anything but a uuid is refused.
  if (
    !OrgIdSchema.safeParse(input.callerOrgId).success ||
    !OrgIdSchema.safeParse(input.custodianOrgId).success
  ) {
    return { kind: 'no_reach' };
  }
  if (input.callerOrgId === input.custodianOrgId) {
    return { kind: 'reach', via: 'custodian' };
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
    return { kind: 'unavailable', reason: ORG_NOT_IN_TREE };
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

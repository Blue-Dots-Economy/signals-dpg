import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import { callerChannel, type CallerChannel } from './caller_channel';
import { checkOrgReach } from './org_reach';

export { callerChannel, type CallerChannel };

export type OrgVia = Exclude<CallerChannel, 'owner' | 'none'>;

export type Caller =
  | { kind: 'owner'; account_id: string }
  | {
      kind: 'org';
      org_id: string;
      org_type: 'aggregator' | 'network_service';
      via: OrgVia;
    };

export type CustodyCheck = 'ok' | 'not_found' | 'unavailable';

/**
 * Who the request acts for: the signed-in owner, or the org in
 * `request.acting_org` (set by the acting-org preHandler, so it must run
 * first). A service caller acting for no org is `none`.
 */
export function resolveCaller(request: FastifyRequest): Caller | { kind: 'none' } {
  const channel = callerChannel(request);
  if (channel === 'none') return { kind: 'none' };
  if (channel === 'owner') return { kind: 'owner', account_id: request.user.id };
  const org = request.acting_org;
  if (!org) return { kind: 'none' };
  return { kind: 'org', org_id: org.org_id, org_type: org.org_type, via: channel };
}

/**
 * Whether the caller may reach the item. An owner reaches the items their
 * account created; an aggregator reaches items whose custodian is its org or
 * below it in the org tree; a `network_service` org acting through its own
 * service token reaches every item.
 * `not_found` is answered as 404 so the item's existence is not disclosed;
 * `unavailable` (the org tree cannot answer) as 503.
 */
export async function assertCustody(
  caller: Caller,
  item: { custodian_org_id: string | null; created_by: string },
  log: FastifyBaseLogger,
): Promise<CustodyCheck> {
  if (caller.kind === 'owner') {
    return item.created_by === caller.account_id ? 'ok' : 'not_found';
  }
  // The network-wide scope belongs to a network_service org's own service
  // token; any other route to that org is held to custody like an aggregator.
  if (caller.org_type === 'network_service' && caller.via === 'service') return 'ok';
  if (item.custodian_org_id === null) return 'not_found';
  const reach = await checkOrgReach(
    { callerOrgId: caller.org_id, custodianOrgId: item.custodian_org_id },
    log,
  );
  if (reach.kind === 'reach') return 'ok';
  return reach.kind === 'no_reach' ? 'not_found' : 'unavailable';
}

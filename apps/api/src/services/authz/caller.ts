import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import { authConfig } from '@/config';
import { checkOrgReach } from './org_reach';

/**
 * How the request authenticated:
 *
 * - `owner`: a cookie session, the only channel a person has.
 * - `forwarded`: a coordinator token forwarded by a service (`forwarded_user`).
 * - `narrowed`: a service token whose client is in `SERVICE_NARROWED_CLIENT_IDS`.
 * - `service`: any other service token, or an `x-api-key`.
 * - `none`: nothing resolved (auth off, or a route without auth).
 */
export type CallerChannel = 'owner' | 'forwarded' | 'narrowed' | 'service' | 'none';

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
 * Reads the channel from the fields `auth_middleware` sets. A cookie session
 * sets `request.user` and none of `forwarded_user`, `service_client_id` or
 * `api_key_user_id`, which every other channel sets.
 */
export function callerChannel(request: FastifyRequest): CallerChannel {
  if (request.forwarded_user) return 'forwarded';
  const clientId = request.service_client_id;
  if (clientId !== undefined) {
    return authConfig.service_narrowed_client_ids.includes(clientId) ? 'narrowed' : 'service';
  }
  if (request.api_key_user_id !== undefined) return 'service';
  const userId: unknown = request.user?.id;
  return typeof userId === 'string' && userId !== '' ? 'owner' : 'none';
}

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
 * below it in the org tree; a `network_service` org reaches every item.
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
  if (caller.org_type === 'network_service') return 'ok';
  if (item.custodian_org_id === null) return 'not_found';
  const reach = await checkOrgReach(
    { callerOrgId: caller.org_id, custodianOrgId: item.custodian_org_id },
    log,
  );
  if (reach.kind === 'reach') return 'ok';
  return reach.kind === 'no_reach' ? 'not_found' : 'unavailable';
}

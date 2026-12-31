import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import { callerChannel, type CallerChannel } from './caller_channel';
import { namedContactReach } from './named_contact';
import { checkProfileReach, coordinatorScope, type CoordinatorScope, type ProfileCustody } from './profile_reach';
import { isSubjectProfile } from './subject_scope';

export { callerChannel, type CallerChannel };

export type OrgVia = Exclude<CallerChannel, 'owner' | 'none'>;

export type Caller =
  /**
   * `subject_identity_id` is set for a child session (`request.subject_scope`):
   * the account is the guardian's, and only that child's profiles are reached.
   */
  | { kind: 'owner'; account_id: string; subject_identity_id?: string }
  | {
      kind: 'org';
      org_id: string;
      org_type: 'aggregator' | 'network_service';
      via: OrgVia;
      /** Which of the org's profiles the call reaches; unused by a network-wide service. */
      scope: CoordinatorScope;
      /** Set when the call sent an aggregator's old org id (`request.acting_org.old_org`; until #1270). */
      old_org?: { id: string; coordinator_id: string };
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
  if (channel === 'owner') {
    const scope = request.subject_scope;
    return scope
      ? { kind: 'owner', account_id: request.user.id, subject_identity_id: scope.identity_id }
      : { kind: 'owner', account_id: request.user.id };
  }
  const org = request.acting_org;
  if (!org) return { kind: 'none' };
  return {
    kind: 'org',
    org_id: org.org_id,
    org_type: org.org_type,
    via: channel,
    scope: coordinatorScope(request),
    ...(org.old_org && { old_org: org.old_org }),
  };
}

/**
 * Whether the caller may reach the item. An owner reaches the items their
 * account created and the profiles they are a named contact on
 * (`named_contact.ts`); an aggregator reaches what `checkProfileReach` allows (a
 * coordinator their own profiles, an org owner the whole org); a `network_service` org acting through its own
 * service token reaches every item. A child session's owner reaches only the
 * guardian's profiles whose `subject` row names its identity row; a record
 * without an `item_id` (an action, an account) is never reached that way.
 * `not_found` is answered as 404 so the item's existence is not disclosed;
 * `unavailable` (the org tree cannot answer) as 503.
 */
async function ownerCustody(
  caller: Extract<Caller, { kind: 'owner' }>,
  item: { created_by: string; item_id?: string },
  log: FastifyBaseLogger,
): Promise<CustodyCheck> {
  if (caller.subject_identity_id !== undefined) {
    if (item.created_by !== caller.account_id || item.item_id === undefined) return 'not_found';
    return (await isSubjectProfile(item.item_id, caller.subject_identity_id)) ? 'ok' : 'not_found';
  }
  if (item.created_by === caller.account_id) return 'ok';
  if (item.item_id === undefined) return 'not_found';
  return namedContactReach(caller.account_id, item.item_id, log);
}

export async function assertCustody(
  caller: Caller,
  item: ProfileCustody & { created_by: string; item_id?: string },
  log: FastifyBaseLogger,
): Promise<CustodyCheck> {
  if (caller.kind === 'owner') return ownerCustody(caller, item, log);
  // The network-wide scope belongs to a network_service org's own service
  // token; any other route to that org is held to custody like an aggregator.
  if (caller.org_type === 'network_service' && caller.via === 'service') return 'ok';
  return checkProfileReach(caller, item, log);
}

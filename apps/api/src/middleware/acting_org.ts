import type { FastifyRequest, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { organization, member } from '../../db/postgres/schema/auth.js';
import { authConfig } from '@/config';
import { ACTING_ORG_WILDCARD } from '@/utils/keycloak_token';
import { isAccountId } from '@/utils/account_id';
import { callerChannel } from '@/services/authz/caller_channel';
import { newIdsOf } from '@/services/authz/old_org_id';
import { logOldOrgId } from './rollover_call';

const get_header_value = (raw: string | string[] | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const first = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = first?.trim();
  return trimmed ? trimmed : undefined;
};

/**
 * Fastify preHandler that resolves the acting org for a request.
 *
 * Reads `x-acting-org-id` (or, under claim enforcement, a single-org grant) and
 * the authenticated `request.user`. Checks the org is inside the token grant
 * when `ACTING_ORG_SOURCE` enforces it or the caller is a forwarded user
 * token (`request.forwarded_user`, #1054), is a `network_service` org known here
 * or an aggregator-dpg org id, and that the user is a member of some
 * org. A service call may also send an aggregator's old org id, which is
 * replaced by the new one and its coordinator (`old_org`, until #1270). On success attaches
 * `request.acting_org`; otherwise sends an error reply. It does not check which
 * users the org may reach; routes do that.
 * Design: docs/architecture/api-middleware-acting-org-scope.md.
 *
 * A refusal returns the reply, so Fastify waits for it. Without that, the next
 * hook can start while a route's onSend is still running.
 *
 * A plain async function rather than `preHandlerAsyncHookHandler` so unit
 * tests can call it without binding a FastifyInstance `this`.
 */
export const acting_org_preHandler = async (
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | undefined> => {
  /**
   * The header selects the org in every mode; `ACTING_ORG_SOURCE` controls
   * whether it must fall inside the token's `signals_acting_orgs` grant.
   * An `undefined` grant means the token carried no claim; an empty grant
   * authorises nothing.
   */
  const grant = request.acting_org_grant;
  const grant_is_wildcard = grant?.includes(ACTING_ORG_WILDCARD) === true;
  // A forwarded coordinator token names its one org, whatever ACTING_ORG_SOURCE
  // says: the grant is the only thing tying the call to that coordinator's org.
  const forwarded = request.forwarded_user !== undefined;
  const claim_enforced = authConfig.acting_org_claim_enforced || forwarded;

  if (forwarded && (grant?.length !== 1 || grant_is_wildcard)) {
    return reply.code(403).send({
      error: 'ACTING_ORG_CLAIM_MISSING',
      message: 'a forwarded user token must grant exactly one acting org',
    });
  }

  if (authConfig.acting_org_claim_required && grant === undefined) {
    return reply.code(403).send({
      error: 'ACTING_ORG_CLAIM_MISSING',
      message:
        'this token carries no acting-org grant; ACTING_ORG_SOURCE=claim_required',
    });
  }

  let acting_org_id = get_header_value(
    request.headers['x-acting-org-id'] as string | string[] | undefined,
  );

  // A grant naming exactly one org is unambiguous, so the header is optional.
  if (!acting_org_id && claim_enforced && grant?.length === 1 && !grant_is_wildcard) {
    acting_org_id = grant[0];
  }

  if (!acting_org_id) {
    return reply.code(400).send({
      error: 'MISSING_ACTING_ORG',
      message: 'x-acting-org-id header is required',
    });
  }

  // Under claim enforcement, an asserted org outside the grant is refused.
  if (
    claim_enforced &&
    grant !== undefined &&
    !grant_is_wildcard &&
    !grant.includes(acting_org_id)
  ) {
    request.log.warn(
      { asserted_org_id: acting_org_id, grant },
      'acting-org assertion refused: outside the token grant',
    );
    return reply.code(403).send({
      error: 'ACTING_ORG_NOT_GRANTED',
      message: `this token may not act for org ${acting_org_id}`,
    });
  }

  const service_user_id = (request.user as { id?: string } | undefined)?.id;
  if (!service_user_id) {
    return reply.code(401).send({
      error: 'UNAUTHENTICATED',
      message: 'service apikey is required',
    });
  }

  const org_rows = await db
    .select({ id: organization.id, type: organization.type, metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, acting_org_id))
    .limit(1);
  const org_row = org_rows[0];
  const channel = callerChannel(request);
  // An aggregator's old id has a row here. Only a service may still send one,
  // and only when the row names the new ids (until #1270).
  const new_ids = channel === 'service' && org_row?.type === 'aggregator' ? newIdsOf(org_row.metadata) : null;
  // Every other accepted row is a network_service org. aggregator-dpg owns its
  // orgs, so any other uuid is one of those, whether or not it exists: an
  // unknown id matches no profile.
  const org_type_raw = org_row?.type ?? (isAccountId(acting_org_id) ? 'aggregator' : undefined);
  if (org_type_raw === undefined) {
    return reply.code(404).send({
      error: 'ACTING_ORG_NOT_FOUND',
      message: `org ${acting_org_id} does not exist`,
    });
  }

  // A forwarded coordinator and a narrowed service client act only for an
  // aggregator; network-admin powers through either wait for a decision (#1054).
  const aggregator_only = forwarded || channel === 'narrowed';
  const org_type = org_row !== undefined && new_ids === null ? 'network_service' : 'aggregator';
  if (org_type_raw !== org_type || (aggregator_only && org_type !== 'aggregator')) {
    return reply.code(403).send({
      error: 'ACTING_ORG_TYPE_NOT_ALLOWED',
      message: `org type ${org_type_raw} cannot be asserted as acting org`,
    });
  }

  // A participant without a `member` row is refused here. Which users the org
  // may reach is checked downstream, per route.
  const member_rows = await db
    .select({ id: member.id })
    .from(member)
    .where(eq(member.userId, service_user_id))
    .limit(1);

  if (member_rows.length === 0) {
    return reply.code(403).send({
      error: 'SERVICE_USER_NOT_REGISTERED',
      message: 'service user is not a member of any org',
    });
  }

  request.acting_org = {
    org_id: new_ids?.org_id ?? acting_org_id,
    org_type,
    service_user_id,
    ...(new_ids && { old_org: { id: acting_org_id, coordinator_id: new_ids.coordinator_id } }),
  };
  if (new_ids) logOldOrgId(request);
  return undefined;
};

import type { FastifyRequest } from 'fastify';
import type { LedgerContext } from './ledger';

type LedgerRequest = Pick<FastifyRequest, 'user' | 'service_client_id' | 'acting_org'>;

/**
 * The ledger's actor: the service for any service token, including a forwarded
 * coordinator's (the coordinator is not a Signals account; their id is in the
 * request log), else the signed-in account.
 */
export const ledgerActor = (request: Pick<FastifyRequest, 'user' | 'service_client_id'>): string =>
  request.service_client_id === undefined ? `account:${request.user.id}` : `service:${request.service_client_id}`;

/**
 * Who records consent on this request: the actor, the org it acts for, and
 * `self` when a person records their own. An org's channel is not known here.
 */
export function requestLedgerContext(request: LedgerRequest, idempotencyKey: string | null = null): LedgerContext {
  const org = request.acting_org?.org_id ?? null;
  return {
    actor: ledgerActor(request),
    onBehalfOrgId: org,
    channel: org === null && request.service_client_id === undefined ? 'self' : null,
    idempotencyKey,
  };
}

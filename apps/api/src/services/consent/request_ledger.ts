import type { FastifyRequest } from 'fastify';
import { IDEMPOTENCY_KEY_PATTERN } from '@/services/idempotency';
import type { LedgerContext } from './ledger';

type LedgerRequest = Pick<FastifyRequest, 'user' | 'service_client_id' | 'acting_org'> & {
  headers?: FastifyRequest['headers'];
};

/**
 * The ledger's actor: the service for any service token, including a forwarded
 * coordinator's (the coordinator is not a Signals account; their id is in the
 * request log), else the signed-in account.
 */
export const ledgerActor = (request: Pick<FastifyRequest, 'user' | 'service_client_id'>): string =>
  request.service_client_id === undefined ? `account:${request.user.id}` : `service:${request.service_client_id}`;

/** The request's `Idempotency-Key`, when it sent a well-formed one. */
function keyOf(request: LedgerRequest): string | null {
  const header = request.headers?.['idempotency-key'];
  return typeof header === 'string' && IDEMPOTENCY_KEY_PATTERN.test(header) ? header : null;
}

/**
 * Who records consent on this request: the actor, the org it acts for, and
 * `self` when a person records their own. An org's channel is not known here.
 * The request's `Idempotency-Key` is stamped on the rows when it sent one.
 */
export function requestLedgerContext(request: LedgerRequest, idempotencyKey: string | null = keyOf(request)): LedgerContext {
  const org = request.acting_org?.org_id ?? null;
  return {
    actor: ledgerActor(request),
    onBehalfOrgId: org,
    channel: org === null && request.service_client_id === undefined ? 'self' : null,
    idempotencyKey,
  };
}

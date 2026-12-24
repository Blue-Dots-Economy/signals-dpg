import { describe, expect, it } from 'vitest';
import { ledgerActor, requestLedgerContext } from '../request_ledger';

describe('request ledger context', () => {
  it('the actor is the service for a service token, else the account', () => {
    expect(ledgerActor({ user: { id: 'a' }, service_client_id: 'svc' } as never)).toBe('service:svc');
    expect(ledgerActor({ user: { id: 'a' } } as never)).toBe('account:a');
  });

  it("a person's own write is self; an org's carries the org and no channel", () => {
    expect(requestLedgerContext({ user: { id: 'a' } } as never)).toEqual({
      actor: 'account:a',
      onBehalfOrgId: null,
      channel: 'self',
      idempotencyKey: null,
    });
    const org = { user: { id: 's' }, service_client_id: 'svc', acting_org: { org_id: 'o1' } } as never;
    expect(requestLedgerContext(org, 'k')).toEqual({ actor: 'service:svc', onBehalfOrgId: 'o1', channel: null, idempotencyKey: 'k' });
  });

  it("stamps the request's Idempotency-Key on the rows, when it sent a well-formed one", () => {
    const withKey = { user: { id: 'a' }, headers: { 'idempotency-key': 'abc-123' } } as never;
    expect(requestLedgerContext(withKey).idempotencyKey).toBe('abc-123');
    const malformed = { user: { id: 'a' }, headers: { 'idempotency-key': 'has space' } } as never;
    expect(requestLedgerContext(malformed).idempotencyKey).toBeNull();
  });
});

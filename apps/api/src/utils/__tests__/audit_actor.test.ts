import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { requestActor } from '../audit_actor';

type ActorRequest = Pick<FastifyRequest, 'user' | 'service_client_id' | 'forwarded_user'>;
const req = (r: Omit<ActorRequest, 'user'>): ActorRequest => ({ user: { id: 'u-1', email: 'u@example.test', name: 'U' }, ...r });

describe('requestActor', () => {
  it('records the signed-in account for a session', () => {
    expect(requestActor(req({}))).toBe('account:u-1');
  });

  it('records the calling service for a service token', () => {
    expect(requestActor(req({ service_client_id: 'aggregator-dpg' }))).toBe('service:aggregator-dpg');
  });

  it('records the coordinator, not the paired service, for a forwarded token', () => {
    expect(
      requestActor(
        req({
          service_client_id: 'aggregator-dpg',
          forwarded_user: { sub: 's', user_id: 'coord-1', azp: 'aggr-ui', roles: [] },
        }),
      ),
    ).toBe('account:coord-1');
  });

  it('falls back to the paired service when a forwarded token carries no user_id', () => {
    expect(
      requestActor(
        req({ service_client_id: 'aggregator-dpg', forwarded_user: { sub: 's', user_id: undefined, azp: 'aggr-ui', roles: [] } }),
      ),
    ).toBe('service:aggregator-dpg');
  });
});

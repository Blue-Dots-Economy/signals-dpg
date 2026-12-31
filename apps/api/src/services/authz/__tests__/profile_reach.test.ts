import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';

vi.mock('@/config', () => ({
  authConfig: { service_narrowed_client_ids: ['qr-form'] },
}));

const checkOrgReach = vi.fn();
vi.mock('../org_reach', () => ({
  checkOrgReach: (...args: unknown[]) => checkOrgReach(...args),
}));

import { checkProfileReach, coordinatorScope, COORDINATOR_HEADER } from '../profile_reach';

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as FastifyBaseLogger;

const ORG = '11111111-1111-4111-8111-111111111111';
const PARENT = '22222222-2222-4222-8222-222222222222';
const ASHA = '33333333-3333-4333-8333-333333333333';
const RAVI = '44444444-4444-4444-8444-444444444444';

const requestWith = (fields: Record<string, unknown>): FastifyRequest =>
  ({ headers: {}, user: { id: 'svc' }, ...fields }) as unknown as FastifyRequest;
const forwarded = (over: Record<string, unknown>) =>
  requestWith({
    service_client_id: 'aggregator-dpg',
    forwarded_user: { sub: 'kc-1', user_id: ASHA, azp: 'aggregator-portal', roles: ['coordinator'], ...over },
  });

beforeEach(() => checkOrgReach.mockReset());

describe('coordinatorScope', () => {
  it('limits a coordinator token to that coordinator', () => {
    expect(coordinatorScope(forwarded({}))).toEqual({ kind: 'coordinator', coordinator_id: ASHA });
  });

  it.each(['org_admin', 'network_admin'])('gives the owner login (%s) the whole org', (role) => {
    expect(coordinatorScope(forwarded({ user_id: undefined, roles: [role] }))).toEqual({ kind: 'org' });
  });

  it('keeps a token that names a coordinator to that coordinator, whatever its roles', () => {
    expect(coordinatorScope(forwarded({ roles: ['org_admin'] }))).toEqual({ kind: 'coordinator', coordinator_id: ASHA });
  });

  it('refuses a token that names no coordinator and holds no owner role', () => {
    expect(coordinatorScope(forwarded({ user_id: undefined }))).toEqual({ kind: 'missing' });
  });

  it('refuses a token whose coordinator id is malformed', () => {
    expect(coordinatorScope(forwarded({ user_id: 'nope', roles: ['org_admin'] }))).toEqual({ kind: 'missing' });
  });

  it('ignores the header on a forwarded token', () => {
    const request = forwarded({});
    request.headers[COORDINATOR_HEADER] = RAVI;
    expect(coordinatorScope(request)).toEqual({ kind: 'coordinator', coordinator_id: ASHA });
  });

  it.each(['aggregator-dpg', 'qr-form'])('takes the coordinator a service (%s) names', (client) => {
    const request = requestWith({ service_client_id: client, headers: { [COORDINATOR_HEADER]: ` ${RAVI} ` } });
    expect(coordinatorScope(request)).toEqual({ kind: 'coordinator', coordinator_id: RAVI });
  });

  it.each([{}, { [COORDINATOR_HEADER]: '' }, { [COORDINATOR_HEADER]: 'nope' }, { [COORDINATOR_HEADER]: [ASHA, RAVI] }])(
    'refuses a service call with no single valid coordinator: %j',
    (headers) => {
      expect(coordinatorScope(requestWith({ service_client_id: 'aggregator-dpg', headers }))).toEqual({ kind: 'missing' });
    },
  );

  it.each([{}, { [COORDINATOR_HEADER]: RAVI }])(
    "limits an old organisation id to its own coordinator, whatever the header names: %j",
    (headers) => {
      const request = requestWith({
        api_key_user_id: 'svc',
        headers,
        acting_org: {
          org_id: ORG,
          org_type: 'aggregator',
          service_user_id: 'svc',
          old_org: { id: 'org_old', coordinator_id: ASHA },
        },
      });
      expect(coordinatorScope(request)).toEqual({ kind: 'coordinator', coordinator_id: ASHA });
    },
  );

  it('refuses a signed-in person: they act for no org', () => {
    expect(coordinatorScope(requestWith({ headers: { [COORDINATOR_HEADER]: ASHA } }))).toEqual({ kind: 'missing' });
  });
});

describe('checkProfileReach', () => {
  const profile = { custodian_org_id: ORG, custodian_coordinator_id: ASHA };
  const asha = { kind: 'coordinator', coordinator_id: ASHA } as const;
  const ravi = { kind: 'coordinator', coordinator_id: RAVI } as const;

  it('lets a coordinator reach their own profile without asking the org tree', async () => {
    expect(await checkProfileReach({ org_id: ORG, scope: asha }, profile, log)).toBe('ok');
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it("hides a profile from another coordinator in the same org", async () => {
    expect(await checkProfileReach({ org_id: ORG, scope: ravi }, profile, log)).toBe('not_found');
  });

  it("hides the coordinator's old profile once they act for another org", async () => {
    expect(await checkProfileReach({ org_id: PARENT, scope: asha }, profile, log)).toBe('not_found');
  });

  it('hides a profile with no coordinator from every coordinator', async () => {
    expect(await checkProfileReach({ org_id: ORG, scope: asha }, { ...profile, custodian_coordinator_id: null }, log)).toBe('not_found');
  });

  it.each([
    [{ kind: 'reach', via: 'custodian' }, 'ok'],
    [{ kind: 'reach', via: 'ancestor' }, 'ok'],
    [{ kind: 'no_reach' }, 'not_found'],
    [{ kind: 'unavailable', reason: 'timeout' }, 'unavailable'],
  ])('answers an org owner from the org tree: %j', async (reach, expected) => {
    checkOrgReach.mockResolvedValueOnce(reach);
    expect(await checkProfileReach({ org_id: ORG, scope: { kind: 'org' } }, profile, log)).toBe(expected);
  });

  it('refuses a missing coordinator, and a profile with no org', async () => {
    expect(await checkProfileReach({ org_id: ORG, scope: { kind: 'missing' } }, profile, log)).toBe('not_found');
    expect(await checkProfileReach({ org_id: ORG, scope: { kind: 'org' } }, { ...profile, custodian_org_id: null }, log)).toBe('not_found');
    expect(checkOrgReach).not.toHaveBeenCalled();
  });
});

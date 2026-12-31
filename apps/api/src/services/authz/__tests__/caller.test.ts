import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';

vi.mock('@/config', () => ({
  authConfig: { service_narrowed_client_ids: ['qr-form'] },
}));

const checkOrgReach = vi.fn();
vi.mock('../org_reach', () => ({
  ORG_NOT_IN_TREE: 'org is not in the tree',
  checkOrgReach: (...args: unknown[]) => checkOrgReach(...args),
}));

// The subject links of the scoped-owner tests: item id -> the identity row its subject row names.
const subjectLinks = new Map<string, string | null>();
vi.mock('../subject_scope', () => ({
  isSubjectProfile: async (itemId: string, identityId: string) => subjectLinks.get(itemId) === identityId,
}));

// item id -> the account named on it, for the named-contact tests.
const namedOn = new Map<string, string>();
const namedContactReach = vi.fn(
  async (accountId: string, itemId: string): Promise<'ok' | 'not_found' | 'unavailable'> =>
    namedOn.get(itemId) === accountId ? 'ok' : 'not_found',
);
vi.mock('../named_contact', () => ({
  namedContactReach: (accountId: string, itemId: string) => namedContactReach(accountId, itemId),
}));

import { assertCustody, callerChannel, resolveCaller, type Caller } from '../caller';

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as FastifyBaseLogger;

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const AGGREGATOR = { org_id: ORG, org_type: 'aggregator' as const, service_user_id: 'usr_svc' };
const COORDINATOR = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c01';
const OTHER_COORDINATOR = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c02';
const SCOPE = { kind: 'coordinator' as const, coordinator_id: COORDINATOR };
const FORWARDED = { sub: 'kc-1', user_id: COORDINATOR, azp: 'aggregator-portal', roles: ['coordinator'] };

// A partial request: these helpers read only the auth fields.
const requestWith = (fields: Record<string, unknown>): FastifyRequest =>
  fields as unknown as FastifyRequest;

beforeEach(() => {
  checkOrgReach.mockReset();
  subjectLinks.clear();
});

describe('callerChannel', () => {
  it.each([
    ['a cookie session', { user: { id: 'usr_1' } }, 'owner'],
    ['a forwarded token', { user: { id: 'usr_svc' }, service_client_id: 'aggregator-dpg', forwarded_user: FORWARDED }, 'forwarded'],
    ['a narrowed service token', { user: { id: 'usr_svc' }, service_client_id: 'qr-form' }, 'narrowed'],
    ['another service token', { user: { id: 'usr_svc' }, service_client_id: 'aggregator-dpg' }, 'service'],
    [
      'a forwarded token whose service client is also narrowed',
      { user: { id: 'usr_svc' }, service_client_id: 'qr-form', forwarded_user: FORWARDED },
      'forwarded',
    ],
    ['an api key', { user: { id: 'usr_svc' }, api_key_user_id: 'usr_svc' }, 'service'],
    ['no credential', {}, 'none'],
  ])('reads %s', (_label, fields, expected) => {
    expect(callerChannel(requestWith(fields))).toBe(expected);
  });
});

describe('resolveCaller', () => {
  it('makes a cookie session the owner', () => {
    expect(resolveCaller(requestWith({ user: { id: 'usr_1' } }))).toEqual({
      kind: 'owner',
      account_id: 'usr_1',
    });
  });

  it.each([
    ['forwarded', { service_client_id: 'aggregator-dpg', forwarded_user: FORWARDED }],
    ['narrowed', { service_client_id: 'qr-form' }],
    ['service', { service_client_id: 'aggregator-dpg' }],
    ['service', { api_key_user_id: 'usr_svc' }],
  ])('makes a %s caller an org caller from acting_org', (via, fields) => {
    const request = requestWith({
      user: { id: 'usr_svc' },
      acting_org: AGGREGATOR,
      headers: { 'x-acting-coordinator-id': COORDINATOR },
      ...fields,
    });
    expect(resolveCaller(request)).toEqual({
      kind: 'org',
      org_id: ORG,
      org_type: 'aggregator',
      via,
      scope: SCOPE,
    });
  });

  it('carries the old organisation id a service sent', () => {
    const old_org = { id: 'org_old', coordinator_id: COORDINATOR };
    const request = requestWith({
      user: { id: 'usr_svc' },
      acting_org: { ...AGGREGATOR, old_org },
      headers: {},
      api_key_user_id: 'usr_svc',
    });
    expect(resolveCaller(request)).toMatchObject({ org_id: ORG, scope: SCOPE, old_org });
  });

  it('carries the subject scope of a child session', () => {
    const request = requestWith({ user: { id: 'usr_1' }, subject_scope: { identity_id: 'idn_child' } });
    expect(resolveCaller(request)).toEqual({ kind: 'owner', account_id: 'usr_1', subject_identity_id: 'idn_child' });
  });

  it('never carries a subject scope for an org caller', () => {
    const request = requestWith({
      user: { id: 'usr_svc' },
      acting_org: AGGREGATOR,
      headers: {},
      service_client_id: 'aggregator-dpg',
      subject_scope: { identity_id: 'idn_child' },
    });
    expect(resolveCaller(request)).toEqual({ kind: 'org', org_id: ORG, org_type: 'aggregator', via: 'service', scope: { kind: 'missing' } });
  });

  it('gives none for a service caller acting for no org', () => {
    const request = requestWith({ user: { id: 'usr_svc' }, service_client_id: 'aggregator-dpg' });
    expect(resolveCaller(request)).toEqual({ kind: 'none' });
  });

  it('gives none with no credential', () => {
    expect(resolveCaller(requestWith({}))).toEqual({ kind: 'none' });
  });
});

describe('assertCustody', () => {
  const owner: Caller = { kind: 'owner', account_id: 'usr_1' };
  const aggregator: Caller = { kind: 'org', org_id: ORG, org_type: 'aggregator', via: 'forwarded', scope: { kind: 'org' } };
  const coordinator: Caller = { ...aggregator, scope: SCOPE };
  const networkService: Caller = {
    kind: 'org',
    org_id: ORG,
    org_type: 'network_service',
    via: 'service',
    scope: { kind: 'org' },
  };
  const item = { custodian_org_id: OTHER_ORG, custodian_coordinator_id: COORDINATOR, created_by: 'usr_1' };

  it('lets the owner reach their own item', async () => {
    expect(await assertCustody(owner, item, log)).toBe('ok');
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it("hides another account's item from the owner", async () => {
    expect(await assertCustody(owner, { ...item, created_by: 'usr_2' }, log)).toBe('not_found');
  });

  it('lets a network_service org through', async () => {
    expect(await assertCustody(networkService, { ...item, custodian_org_id: null }, log)).toBe('ok');
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it.each(['forwarded', 'narrowed'] as const)(
    'gives a network_service org reached %s only its own custody',
    async (via) => {
      const caller: Caller = { ...networkService, via };
      expect(await assertCustody(caller, { ...item, custodian_org_id: null }, log)).toBe('not_found');
      checkOrgReach.mockResolvedValueOnce({ kind: 'no_reach' });
      expect(await assertCustody(caller, item, log)).toBe('not_found');
      expect(checkOrgReach).toHaveBeenCalledWith({ callerOrgId: ORG, custodianOrgId: OTHER_ORG }, log);
    },
  );

  it('asks the org tree for an aggregator and allows on reach', async () => {
    checkOrgReach.mockResolvedValueOnce({ kind: 'reach', via: 'ancestor' });
    expect(await assertCustody(aggregator, item, log)).toBe('ok');
    expect(checkOrgReach).toHaveBeenCalledWith({ callerOrgId: ORG, custodianOrgId: OTHER_ORG }, log);
  });

  it('hides the item from an aggregator without reach', async () => {
    checkOrgReach.mockResolvedValueOnce({ kind: 'no_reach' });
    expect(await assertCustody(aggregator, item, log)).toBe('not_found');
  });

  it('reports unavailable when the org tree cannot answer', async () => {
    checkOrgReach.mockResolvedValueOnce({ kind: 'unavailable', reason: 'timeout' });
    expect(await assertCustody(aggregator, item, log)).toBe('unavailable');
  });

  it("lets a coordinator reach only their own profiles, not a colleague's", async () => {
    const own = { ...item, custodian_org_id: ORG };
    expect(await assertCustody(coordinator, own, log)).toBe('ok');
    expect(await assertCustody(coordinator, { ...own, custodian_coordinator_id: OTHER_COORDINATOR }, log)).toBe('not_found');
    expect(await assertCustody(coordinator, item, log)).toBe('not_found');
    expect(await assertCustody({ ...aggregator, scope: { kind: 'missing' } }, own, log)).toBe('not_found');
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it('hides an item with no custodian from an aggregator', async () => {
    expect(await assertCustody(aggregator, { ...item, custodian_org_id: null }, log)).toBe('not_found');
    expect(checkOrgReach).not.toHaveBeenCalled();
  });
});

describe('assertCustody for a named contact', () => {
  const named: Caller = { kind: 'owner', account_id: 'usr_named' };
  const profile = { item_id: 'itm_job', custodian_org_id: null, custodian_coordinator_id: null, created_by: 'usr_owner' };

  it('lets the person named on a profile reach it', async () => {
    namedOn.set('itm_job', 'usr_named');
    expect(await assertCustody(named, profile, log)).toBe('ok');
  });

  it('hides a profile from someone not named on it', async () => {
    namedOn.set('itm_job', 'usr_named');
    expect(await assertCustody({ kind: 'owner', account_id: 'usr_stranger' }, profile, log)).toBe('not_found');
  });

  it('passes on an unavailable lookup', async () => {
    namedContactReach.mockResolvedValueOnce('unavailable');
    expect(await assertCustody(named, profile, log)).toBe('unavailable');
  });

  it('never reaches a record that names no item, nor through a child session', async () => {
    namedOn.set('itm_job', 'usr_named');
    expect(await assertCustody(named, { custodian_org_id: null, custodian_coordinator_id: null, created_by: 'usr_owner' }, log)).toBe('not_found');
    const child: Caller = { kind: 'owner', account_id: 'usr_named', subject_identity_id: 'idn_x' };
    expect(await assertCustody(child, profile, log)).toBe('not_found');
  });
});

describe('assertCustody for a child session', () => {
  const CHILD = 'idn_child';
  const SIBLING = 'idn_sibling';
  const scoped: Caller = { kind: 'owner', account_id: 'usr_guardian', subject_identity_id: CHILD };
  const profile = (item_id: string, created_by = 'usr_guardian') => ({ item_id, custodian_org_id: null, custodian_coordinator_id: null, created_by });

  it('scoped owner reaches only profiles linked to its identity', async () => {
    subjectLinks.set('itm_child', CHILD);
    expect(await assertCustody(scoped, profile('itm_child'), log)).toBe('ok');
  });

  it("does not reach the guardian's own profile", async () => {
    expect(await assertCustody(scoped, profile('itm_guardian'), log)).toBe('not_found');
  });

  it("does not reach a sibling's profile on the same shared contact", async () => {
    subjectLinks.set('itm_sibling', SIBLING);
    expect(await assertCustody(scoped, profile('itm_sibling'), log)).toBe('not_found');
  });

  it('does not reach an unlinked ward profile', async () => {
    subjectLinks.set('itm_ward', null);
    expect(await assertCustody(scoped, profile('itm_ward'), log)).toBe('not_found');
  });

  it("does not reach a profile linked to its identity but held by another account", async () => {
    subjectLinks.set('itm_other', CHILD);
    expect(await assertCustody(scoped, profile('itm_other', 'usr_other'), log)).toBe('not_found');
  });

  it('refuses a record that names no item', async () => {
    expect(await assertCustody(scoped, { custodian_org_id: null, custodian_coordinator_id: null, created_by: 'usr_guardian' }, log)).toBe('not_found');
  });
});

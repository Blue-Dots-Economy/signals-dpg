import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const { rows } = vi.hoisted(() => ({ rows: [] as Array<Array<{ created_by: string; custodian_org_id: string | null }>> }));
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => rows.shift() ?? [] }) }) }),
  },
}));
// The real rule for owner callers; org cases set their own answers.
vi.mock('@/services/authz/caller', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/authz/caller')>();
  return { assertCustody: vi.fn(real.assertCustody) };
});
vi.mock('@/services/authz/subject_scope', () => ({ isSubjectProfile: vi.fn() }));
vi.mock('@/services/authz/org_reach', () => ({ checkOrgReach: vi.fn() }));
vi.mock('@/services/authz/named_contact', () => ({ namedContactReach: vi.fn(async () => 'not_found') }));

const { assertCustody } = await import('@/services/authz/caller');
const { isSubjectProfile } = await import('@/services/authz/subject_scope');
const { namedContactReach } = await import('@/services/authz/named_contact');
const { actorFromSource, actionAccess } = await import('../_action_access.js');
import type { ActionRow } from '@/services/actions/change_action_status';

function ActionRowFixture(owners: { source_item_owner: string | null; target_item_owner: string | null }): ActionRow {
  const at = new Date('2026-12-01T00:00:00Z');
  return {
    action_id: 'act-1',
    action_type: 'apply',
    action_status: 'pending',
    update_count: 0,
    version: 1,
    partition_network: 'blue_dot',
    source_item_network: 'blue_dot',
    source_item_domain: 'seeker',
    source_item_type: 'profile_1.0',
    source_item_id: 'item-1',
    source_item_instance_url: 'http://localhost',
    target_item_network: 'blue_dot',
    target_item_domain: 'provider',
    target_item_type: 'profile_1.0',
    target_item_id: 'item-2',
    target_item_instance_url: 'http://localhost',
    performed_by_org_id: null,
    performed_by_coordinator_id: null,
    performed_by_service_user_id: null,
    requirements_snapshot: {},
    remarks: null,
    match_score: null,
    created_by: null,
    updated_by: null,
    created_at: at,
    updated_at: at,
    ...owners,
  };
}

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as FastifyBaseLogger;
const OWNER = { kind: 'owner' as const, account_id: 'acct-1' };
const ORG = { kind: 'org' as const, org_id: 'org-1', org_type: 'aggregator' as const, via: 'service' as const, scope: { kind: 'org' as const } };
const SOURCE = { item_network: 'blue_dot', item_domain: 'seeker', item_id: 'item-1' };

describe('actorFromSource', () => {
  beforeEach(() => {
    rows.length = 0;
    vi.mocked(assertCustody).mockReset();
  });

  it('refuses a source profile that does not exist as ITEM_NOT_FOUND', async () => {
    const actor = await actorFromSource(OWNER, undefined, log)({ source_item: SOURCE });
    expect(actor.ok).toBe(false);
    if (!actor.ok) expect(actor.failure.errorCode).toBe('ITEM_NOT_FOUND');
    expect(assertCustody).not.toHaveBeenCalled();
  });

  it('hides a profile outside reach as ITEM_NOT_FOUND and answers an unavailable check as PERMISSIONS_UNAVAILABLE', async () => {
    rows.push([{ created_by: 'acct-2', custodian_org_id: 'org-9' }], [{ created_by: 'acct-2', custodian_org_id: null }]);
    vi.mocked(assertCustody).mockResolvedValueOnce('unavailable');
    const unavailable = await actorFromSource(ORG, { service_user_id: 'svc' }, log)({ source_item: SOURCE });
    const hidden = await actorFromSource(OWNER, undefined, log)({ source_item: SOURCE });
    expect(!hidden.ok && hidden.failure.errorCode).toBe('ITEM_NOT_FOUND');
    expect(!unavailable.ok && unavailable.failure.errorCode).toBe('PERMISSIONS_UNAVAILABLE');
  });

  it('acts as the profile owner, with no audit org for an owner caller', async () => {
    rows.push([{ created_by: 'acct-1', custodian_org_id: null }]);
    vi.mocked(assertCustody).mockResolvedValue('ok');
    const actor = await actorFromSource(OWNER, undefined, log)({ source_item: SOURCE });
    expect(actor).toEqual({
      ok: true,
      effective_user_id: 'acct-1',
      audit: { performed_by_org_id: null, performed_by_coordinator_id: null, performed_by_service_user_id: null },
    });
  });

  it('acts as the owner of a profile in custody and records the org and its service user', async () => {
    rows.push([{ created_by: 'acct-2', custodian_org_id: 'org-1' }], [{ created_by: 'acct-2', custodian_org_id: 'org-1' }]);
    vi.mocked(assertCustody).mockResolvedValue('ok');
    const withUser = await actorFromSource(ORG, { service_user_id: 'svc' }, log)({ source_item: SOURCE });
    const withoutUser = await actorFromSource(ORG, undefined, log)({ source_item: SOURCE });
    expect(withUser).toMatchObject({
      ok: true,
      effective_user_id: 'acct-2',
      audit: { performed_by_org_id: 'org-1', performed_by_service_user_id: 'svc' },
    });
    expect(withoutUser).toMatchObject({ audit: { performed_by_org_id: 'org-1', performed_by_service_user_id: null } });
  });

  it('records the coordinator of an aggregator call, and none for an organisation-wide or network service call', async () => {
    const coordinator_id = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c01';
    const scope = { kind: 'coordinator' as const, coordinator_id };
    vi.mocked(assertCustody).mockResolvedValue('ok');
    const recorded = async (caller: Parameters<typeof actorFromSource>[0]) => {
      rows.push([{ created_by: 'acct-2', custodian_org_id: 'org-1' }]);
      const actor = await actorFromSource(caller, { service_user_id: 'svc' }, log)({ source_item: SOURCE });
      return actor.ok ? actor.audit.performed_by_coordinator_id : actor;
    };
    expect(await recorded({ ...ORG, scope })).toBe(coordinator_id);
    expect(await recorded(ORG)).toBeNull();
    expect(await recorded({ ...ORG, org_type: 'network_service', scope })).toBeNull();
  });

  it('lets a named contact start an action from the profile, as its owner', async () => {
    rows.push([{ created_by: 'acct-2', custodian_org_id: null }], [{ created_by: 'acct-2', custodian_org_id: null }]);
    vi.mocked(namedContactReach).mockResolvedValueOnce('ok').mockResolvedValueOnce('not_found');
    const named = await actorFromSource(OWNER, undefined, log)({ source_item: SOURCE });
    expect(named).toEqual({
      ok: true,
      effective_user_id: 'acct-2',
      audit: { performed_by_org_id: null, performed_by_coordinator_id: null, performed_by_service_user_id: null },
    });
    const stranger = await actorFromSource(OWNER, undefined, log)({ source_item: SOURCE });
    expect(!stranger.ok && stranger.failure.errorCode).toBe('ITEM_NOT_FOUND');
  });
});

describe('actionAccess', () => {
  const action = ActionRowFixture({ source_item_owner: 'acct-1', target_item_owner: 'acct-2' });

  beforeEach(() => {
    rows.length = 0;
    vi.mocked(assertCustody).mockReset();
  });

  it('shows an owner an action on either side and hides one on neither side', async () => {
    expect(await actionAccess(OWNER, log).hiddenFrom(action)).toBeNull();
    expect(await actionAccess({ kind: 'owner', account_id: 'acct-2' }, log).hiddenFrom(action)).toBeNull();
    const hidden = await actionAccess({ kind: 'owner', account_id: 'acct-3' }, log).hiddenFrom(action);
    expect(hidden?.errorCode).toBe('ACTION_NOT_FOUND');
  });

  it('hides from an org with no custody of either side, and reports an unavailable check', async () => {
    rows.push([], [{ created_by: 'acct-2', custodian_org_id: 'org-9' }]);
    vi.mocked(assertCustody).mockResolvedValueOnce('not_found');
    expect((await actionAccess(ORG, log).hiddenFrom(action))?.errorCode).toBe('ACTION_NOT_FOUND');

    rows.push([{ created_by: 'acct-1', custodian_org_id: 'org-9' }], [{ created_by: 'acct-2', custodian_org_id: 'org-9' }]);
    vi.mocked(assertCustody).mockResolvedValueOnce('not_found').mockResolvedValueOnce('unavailable');
    expect((await actionAccess(ORG, log).hiddenFrom(action))?.errorCode).toBe('PERMISSIONS_UNAVAILABLE');
  });

  it('shows an org the action when it has custody of one side', async () => {
    rows.push([{ created_by: 'acct-1', custodian_org_id: 'org-9' }], [{ created_by: 'acct-2', custodian_org_id: 'org-1' }]);
    vi.mocked(assertCustody).mockResolvedValueOnce('not_found').mockResolvedValueOnce('ok');
    expect(await actionAccess(ORG, log).hiddenFrom(action)).toBeNull();
  });

  it('resolves the party the caller acts for, refusing the wrong side with its own code', async () => {
    const sender = actionAccess(OWNER, log);
    expect(await sender.resolveParty(action, 'source')).toEqual({ ok: true, userId: 'acct-1' });
    const notReceiver = await sender.resolveParty(action, 'target');
    expect(!notReceiver.ok && notReceiver.failure.errorCode).toBe('NOT_TARGET_ITEM_OWNER');

    const receiver = actionAccess({ kind: 'owner', account_id: 'acct-2' }, log);
    expect(await receiver.resolveParty(action, 'target')).toEqual({ ok: true, userId: 'acct-2' });
    const notSender = await receiver.resolveParty(action, 'source');
    expect(!notSender.ok && notSender.failure.errorCode).toBe('NOT_SOURCE_ITEM_OWNER');
  });

  it('lets an org act for the owner of the side in its custody, but not for a side with no recorded owner', async () => {
    rows.push([{ created_by: 'acct-2', custodian_org_id: 'org-1' }]);
    vi.mocked(assertCustody).mockResolvedValueOnce('ok');
    expect(await actionAccess(ORG, log).resolveParty(action, 'target')).toEqual({ ok: true, userId: 'acct-2' });

    const ownerless = ActionRowFixture({ source_item_owner: 'acct-1', target_item_owner: null });
    rows.push([{ created_by: 'acct-2', custodian_org_id: 'org-1' }]);
    vi.mocked(assertCustody).mockResolvedValueOnce('ok');
    const refused = await actionAccess(ORG, log).resolveParty(ownerless, 'target');
    expect(!refused.ok && refused.failure.errorCode).toBe('NOT_TARGET_ITEM_OWNER');
  });

  it('lets a named contact on a profile answer for that side, acting as its owner', async () => {
    const named = { kind: 'owner' as const, account_id: 'acct-9' };
    vi.mocked(namedContactReach).mockImplementation(async (_account, itemId) => (itemId === 'item-2' ? 'ok' : 'not_found'));
    expect(await actionAccess(named, log).hiddenFrom(action)).toBeNull();
    expect(await actionAccess(named, log).resolveParty(action, 'target')).toEqual({ ok: true, userId: 'acct-2' });
    const notSender = await actionAccess(named, log).resolveParty(action, 'source');
    expect(!notSender.ok && notSender.failure.errorCode).toBe('NOT_SOURCE_ITEM_OWNER');
    vi.mocked(namedContactReach).mockImplementation(async () => 'not_found');
  });

  it('hides an action from someone named on neither side, and answers an unavailable lookup', async () => {
    const stranger = { kind: 'owner' as const, account_id: 'acct-9' };
    expect((await actionAccess(stranger, log).hiddenFrom(action))?.errorCode).toBe('ACTION_NOT_FOUND');
    vi.mocked(namedContactReach).mockResolvedValueOnce('unavailable');
    expect((await actionAccess(stranger, log).hiddenFrom(action))?.errorCode).toBe('PERMISSIONS_UNAVAILABLE');
  });

  it('lets a child session act only on the side of a profile linked to the child', async () => {
    const child = { kind: 'owner' as const, account_id: 'acct-2', subject_identity_id: 'ident-1' };
    vi.mocked(isSubjectProfile).mockResolvedValueOnce(true);
    expect(await actionAccess(child, log).resolveParty(action, 'target')).toEqual({ ok: true, userId: 'acct-2' });
    expect(isSubjectProfile).toHaveBeenCalledWith('item-2', 'ident-1');

    vi.mocked(isSubjectProfile).mockResolvedValueOnce(false);
    const refused = await actionAccess(child, log).resolveParty(action, 'target');
    expect(!refused.ok && refused.failure.errorCode).toBe('NOT_TARGET_ITEM_OWNER');
  });
});

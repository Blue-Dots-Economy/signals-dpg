import { describe, it, expect, vi } from 'vitest';

vi.mock('@/services/accounts/account_store', () => ({ findAccountById: vi.fn() }));
vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@api/db/postgres/schema/auth', () => ({ member: {} }));
vi.mock('@/network_configs', () => ({ getNetworkConfigById: vi.fn() }));

import { resolve_service_participant } from '../_resolve_service_participant.js';

const network_service = {
  org_id: 'org_signals',
  org_type: 'network_service' as const,
  service_user_id: 'svc_ns',
};
const aggregator = {
  org_id: 'org_agg_a',
  org_type: 'aggregator' as const,
  service_user_id: 'svc_agg',
};

const lookup = (rows: Record<string, { age: number | null }>) =>
  vi.fn(async (uid: string) => {
    const row = rows[uid];
    return row ? { id: uid, ...row } : null;
  });

const member = vi.fn(async () => true);

describe('resolve_service_participant', () => {
  it('400 CANNOT_OVERRIDE_SELF without an acting org', async () => {
    const result = await resolve_service_participant({
      acting_org: undefined,
      acting_as_user_id: 'usr_p',
      is_org_member: member,
      lookup_participant: lookup({ usr_p: { age: 30 } }),
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'CANNOT_OVERRIDE_SELF' });
  });

  it('403 ACTING_ORG_TYPE_NOT_ALLOWED for an aggregator', async () => {
    const participants = lookup({ usr_p: { age: 30 } });
    const result = await resolve_service_participant({
      acting_org: aggregator,
      acting_as_user_id: 'usr_p',
      lookup_participant: participants,
      is_org_member: member,
    });
    expect(result).toMatchObject({ ok: false, status: 403, error: 'ACTING_ORG_TYPE_NOT_ALLOWED' });
    expect(participants).not.toHaveBeenCalled();
  });

  it('404 USER_NOT_FOUND for an unknown participant', async () => {
    const result = await resolve_service_participant({
      acting_org: network_service,
      acting_as_user_id: 'usr_missing',
      is_org_member: member,
      lookup_participant: lookup({}),
    });
    expect(result).toMatchObject({ ok: false, status: 404, error: 'USER_NOT_FOUND' });
  });

  it('resolves an adult participant for a network_service org', async () => {
    const result = await resolve_service_participant({
      acting_org: network_service,
      acting_as_user_id: 'usr_p',
      is_org_member: member,
      lookup_participant: lookup({ usr_p: { age: 30 } }),
    });
    expect(result).toEqual({
      ok: true,
      user_id: 'usr_p',
      is_minor: false,
      age_unknown: false,
      audit: { performed_by_org_id: 'org_signals', performed_by_service_user_id: 'svc_ns' },
    });
  });

  it('returns the stored id, not the id as typed', async () => {
    const id = 'a1b2c3d4-0000-4000-8000-000000000001';
    const result = await resolve_service_participant({
      acting_org: network_service,
      acting_as_user_id: id.toUpperCase(),
      is_org_member: member,
      lookup_participant: vi.fn(async () => ({ id, age: 30 })),
    });
    expect(result).toMatchObject({ ok: true, user_id: id });
  });

  it('flags a minor', async () => {
    const result = await resolve_service_participant({
      acting_org: network_service,
      acting_as_user_id: 'usr_p',
      is_org_member: member,
      lookup_participant: lookup({ usr_p: { age: 15 } }),
    });
    expect(result).toMatchObject({ ok: true, is_minor: true });
  });

  it('flags a participant with no recorded age as age unknown, not minor', async () => {
    const result = await resolve_service_participant({
      acting_org: network_service,
      acting_as_user_id: 'usr_p',
      is_org_member: member,
      lookup_participant: lookup({ usr_p: { age: null } }),
    });
    expect(result).toMatchObject({ ok: true, is_minor: false, age_unknown: true });
  });

  it('403 ACTING_ORG_NOT_MEMBER when the caller is not a member of the named org', async () => {
    const notMember = vi.fn(async () => false);
    const participants = lookup({ usr_p: { age: 30 } });
    const result = await resolve_service_participant({
      acting_org: network_service,
      acting_as_user_id: 'usr_p',
      lookup_participant: participants,
      is_org_member: notMember,
    });
    expect(result).toMatchObject({ ok: false, status: 403, error: 'ACTING_ORG_NOT_MEMBER' });
    expect(notMember).toHaveBeenCalledWith('svc_ns', 'org_signals');
    expect(participants).not.toHaveBeenCalled();
  });
});

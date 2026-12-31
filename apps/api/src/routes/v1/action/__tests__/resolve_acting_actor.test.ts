import { describe, it, expect, vi } from 'vitest';

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@api/db/postgres/schema/auth', () => ({ user: {} }));

import type { ProfileCustody } from '@/services/authz/profile_reach';
import { resolve_acting_actor } from '../_resolve_acting_actor.js';

const aggregator = {
  org_id: 'org_agg_a',
  org_type: 'aggregator' as const,
  service_user_id: 'svc_agg',
};
const network_service = {
  org_id: 'org_signals',
  org_type: 'network_service' as const,
  service_user_id: 'svc_ns',
};
/**
 * #518 retired the `voice` org type. `organization.type` is plain nullable
 * text, so a row carrying it is still representable at runtime even though the
 * union no longer admits it — hence the cast, and hence the test below.
 */
const retired_voice = {
  org_id: 'org_voice_x',
  org_type: 'voice' as unknown as typeof aggregator.org_type,
  service_user_id: 'svc_voice',
};

const COORDINATOR = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8c01';
const COORDINATOR_SCOPE = { kind: 'coordinator' as const, coordinator_id: COORDINATOR };

const SOURCE = { item_network: 'net', item_domain: 'dom', item_id: 'item_1' };

const custody = (custodian_org_id: string | null): ProfileCustody => ({ custodian_org_id, custodian_coordinator_id: null });

/** Stands in for `checkProfileReach`: reaches the acting aggregator's profiles only. */
const check_custody = async (profile: ProfileCustody) =>
  profile.custodian_org_id === aggregator.org_id ? ('ok' as const) : ('not_found' as const);

const lookup_target_factory = (
  rows: Record<string, ProfileCustody>,
) =>
  vi.fn(async (uid: string, _source: typeof SOURCE) => rows[uid] ?? null);

describe('resolve_acting_actor', () => {
  describe('self-acted (no acting_org)', () => {
    it('returns effective_user_id = request_user_id when no body field', async () => {
      const result = await resolve_acting_actor({
        acting_org: undefined,
        request_user_id: 'usr_self',
        acting_as_user_id: undefined,
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({}),
      });
      expect(result).toEqual({
        ok: true,
        effective_user_id: 'usr_self',
        audit: { performed_by_org_id: null, performed_by_coordinator_id: null, performed_by_service_user_id: null },
      });
    });

    it('400 CANNOT_OVERRIDE_SELF when body field present', async () => {
      const result = await resolve_acting_actor({
        acting_org: undefined,
        request_user_id: 'usr_self',
        acting_as_user_id: 'usr_other',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({}),
      });
      expect(result).toEqual({
        ok: false,
        status: 400,
        error: 'CANNOT_OVERRIDE_SELF',
      });
    });
  });

  describe('tier gate', () => {
    it('rejects the retired `voice` org type (#518)', async () => {
      // The union cannot express this case, so the compiler cannot check it —
      // which is exactly why it needs a test. A `voice` row surviving in some
      // database must be refused here, not silently treated as network-wide.
      // (The network-wide behaviour voice used to assert is covered by the
      // `network_service tier` block below, including a cross-aggregator
      // target.)
      const result = await resolve_acting_actor({
        acting_org: retired_voice,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_target',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_target: custody('org_someone_else'),
        }),
      });
      expect(result).toEqual({
        ok: false,
        status: 403,
        error: 'ACTING_ORG_TYPE_NOT_ALLOWED',
      });
    });

    it('still rejects an org type outside the allowed set', async () => {
      const result = await resolve_acting_actor({
        acting_org: {
          org_id: 'org_employer_1',
          org_type: 'employer' as unknown as typeof aggregator.org_type,
          service_user_id: 'svc_emp',
        },
        request_user_id: 'svc',
        acting_as_user_id: 'usr_target',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_target: custody(null),
        }),
      });
      expect(result).toEqual({
        ok: false,
        status: 403,
        error: 'ACTING_ORG_TYPE_NOT_ALLOWED',
      });
    });

    it('400 MISSING_ACTING_AS_USER_ID for aggregator', async () => {
      const result = await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc',
        acting_as_user_id: undefined,
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({}),
      });
      expect(result).toEqual({
        ok: false,
        status: 400,
        error: 'MISSING_ACTING_AS_USER_ID',
      });
    });

    it('400 MISSING_ACTING_AS_USER_ID for network_service', async () => {
      const result = await resolve_acting_actor({
        acting_org: network_service,
        request_user_id: 'svc',
        acting_as_user_id: undefined,
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({}),
      });
      expect(result).toEqual({
        ok: false,
        status: 400,
        error: 'MISSING_ACTING_AS_USER_ID',
      });
    });
  });

  describe('user existence', () => {
    it('404 USER_NOT_FOUND for aggregator + missing user', async () => {
      const result = await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_missing',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({}),
      });
      expect(result).toEqual({
        ok: false,
        status: 404,
        error: 'USER_NOT_FOUND',
      });
    });

    it('404 USER_NOT_FOUND for network_service + missing user', async () => {
      const result = await resolve_acting_actor({
        acting_org: network_service,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_missing',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({}),
      });
      expect(result).toEqual({
        ok: false,
        status: 404,
        error: 'USER_NOT_FOUND',
      });
    });
  });

  describe('aggregator tier', () => {
    it('happy path: source profile in this aggregator custody', async () => {
      const result = await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_a',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_a: custody('org_agg_a'),
        }),
      });
      expect(result).toEqual({
        ok: true,
        effective_user_id: 'usr_a',
        audit: {
          performed_by_org_id: 'org_agg_a',
          performed_by_coordinator_id: COORDINATOR,
          performed_by_service_user_id: 'svc_agg',
        },
      });
    });

    it('records no coordinator for an organisation-wide call', async () => {
      const result = await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_a',
        source_item: SOURCE,
        check_custody,
        scope: { kind: 'org' },
        lookup_target: lookup_target_factory({
          usr_a: custody('org_agg_a'),
        }),
      });
      expect(result).toMatchObject({
        ok: true,
        audit: { performed_by_org_id: 'org_agg_a', performed_by_coordinator_id: null },
      });
    });

    it('403 NOT_AUTHORIZED_FOR_TARGET when the source profile is in another aggregator custody', async () => {
      const result = await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_other_agg',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_other_agg: custody('org_agg_b'),
        }),
      });
      expect(result).toEqual({
        ok: false,
        status: 403,
        error: 'NOT_AUTHORIZED_FOR_TARGET',
      });
    });

    it('403 NOT_AUTHORIZED_FOR_TARGET when the source profile has no custodian (or is not the user one)', async () => {
      const result = await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_self_reg',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_self_reg: custody(null),
        }),
      });
      expect(result).toEqual({
        ok: false,
        status: 403,
        error: 'NOT_AUTHORIZED_FOR_TARGET',
      });
    });
  });

  describe('network_service tier', () => {
    it('happy path: any user in the network (own aggregator)', async () => {
      const result = await resolve_acting_actor({
        acting_org: network_service,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_a',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_a: custody('org_agg_a'),
        }),
      });
      expect(result).toEqual({
        ok: true,
        effective_user_id: 'usr_a',
        audit: {
          performed_by_org_id: 'org_signals',
          performed_by_coordinator_id: null,
          performed_by_service_user_id: 'svc_ns',
        },
      });
    });

    it('happy path: any user in the network (cross-aggregator user)', async () => {
      const result = await resolve_acting_actor({
        acting_org: network_service,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_other_agg',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_other_agg: custody('org_agg_b'),
        }),
      });
      expect(result.ok).toBe(true);
      expect(result).toMatchObject({
        effective_user_id: 'usr_other_agg',
        audit: { performed_by_org_id: 'org_signals' },
      });
    });

    it('happy path: any user in the network (self-registered user)', async () => {
      const result = await resolve_acting_actor({
        acting_org: network_service,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_self_reg',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({
          usr_self_reg: custody(null),
        }),
      });
      expect(result.ok).toBe(true);
      expect(result).toMatchObject({
        effective_user_id: 'usr_self_reg',
        audit: { performed_by_org_id: 'org_signals' },
      });
    });
  });

  describe('branch-order safety', () => {
    it('503 PERMISSIONS_UNAVAILABLE when custody cannot be checked', async () => {
      const result = await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc_agg',
        acting_as_user_id: 'usr_a',
        source_item: SOURCE,
        check_custody: async () => 'unavailable',
        scope: COORDINATOR_SCOPE,
        lookup_target: lookup_target_factory({ usr_a: custody('org_agg_a') }),
      });
      expect(result).toEqual({ ok: false, status: 503, error: 'PERMISSIONS_UNAVAILABLE' });
    });

    it('lookup_target is NOT called when body field is missing', async () => {
      const spy = lookup_target_factory({});
      await resolve_acting_actor({
        acting_org: aggregator,
        request_user_id: 'svc',
        acting_as_user_id: undefined,
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: spy,
      });
      expect(spy).not.toHaveBeenCalled();
    });

    it('lookup_target IS called for network_service when body field is present', async () => {
      const spy = lookup_target_factory({
        usr_a: custody(null),
      });
      await resolve_acting_actor({
        acting_org: network_service,
        request_user_id: 'svc',
        acting_as_user_id: 'usr_a',
        source_item: SOURCE,
        check_custody,
        scope: COORDINATOR_SCOPE,
        lookup_target: spy,
      });
      expect(spy).toHaveBeenCalledWith('usr_a', SOURCE);
    });
  });
});

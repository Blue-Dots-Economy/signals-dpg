import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';

/**
 * Unit tests for GET /api/v1/aggregator/dashboard/export.
 *
 * The route:
 *   - Reads org.metadata.domains and 400s when missing.
 *   - Accepts ?domain= to narrow within the configured set; 400s otherwise.
 *   - Calls check_and_refresh_if_stale(org_id, domain, force) for each scoped
 *     domain in parallel before streaming the CSV.
 *   - Streams item_metrics rows ordered by (item_domain, item_id), so
 *     multi-domain output is grouped by domain.
 *   - Projects exactly the 32-column COLUMNS list (item_private_state is
 *     never included).
 *
 * Strategy: vi.mock the drizzle db client + staleness service. The select
 * mock branches on the projection: a `{ metadata: ... }` projection returns
 * the org row; everything else streams item_metrics list pages from the
 * `state.list_pages` queue.
 */

const state = {
  org_metadata: JSON.stringify({ domains: ['seeker'] }) as string | null,
  list_pages: [] as Array<Array<Record<string, unknown>>>,
  staleness_calls: [] as Array<{ org_id: string; domain: string; force: boolean }>,
  // Private display-name resolution fixtures. network_cfg=null makes
  // getNetworkConfigById throw — the resolver no-ops and the precomputed
  // displayName passes through (the pre-existing tests' behaviour).
  network_cfg: null as Record<string, unknown> | null,
  item_rows: [] as Array<Record<string, unknown>>,
  items_throw: false,
  decrypt_merge: {} as Record<string, unknown>,
  verification_on: false,
  verification_items: [] as Array<Record<string, unknown>>,
  current_rows: new Map<string, unknown>(),
};

vi.mock('@/feature_configs', () => ({
  getVerificationSettings: vi.fn(async () => (state.verification_on ? { enabled: true } : null)),
}));

vi.mock('@/services/verification/records', () => ({
  loadCurrentRows: vi.fn(async () => state.current_rows),
}));

vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => {
    if (!state.network_cfg) throw new Error('network config not loaded');
    return state.network_cfg;
  }),
}));

vi.mock('@/utils/item_decrypt', () => ({
  decryptItemPrivate: vi.fn((row: { item_state: Record<string, unknown> }) => ({
    mergedState: { ...row.item_state, ...state.decrypt_merge },
  })),
}));

vi.mock('@/services/metrics/staleness', () => ({
  check_and_refresh_if_stale: vi.fn(
    async (aggregator_id: string, domain: string, force = false) => {
      state.staleness_calls.push({ org_id: aggregator_id, domain, force });
      return { refreshed: false, last_computed_at: new Date() };
    },
  ),
  TTL_SECONDS: 3600,
}));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const orgChain = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.limit = () =>
      Promise.resolve(
        state.org_metadata === null
          ? [{ metadata: null }]
          : [{ metadata: state.org_metadata }],
      );
    return chain;
  };

  const listChain = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => chain;
    chain.limit = () => chain;
    chain.offset = () =>
      Promise.resolve(state.list_pages.shift() ?? []);
    return chain;
  };

  const itemsChain = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () =>
      state.items_throw
        ? Promise.reject(new Error('connection terminated'))
        : Promise.resolve(state.item_rows);
    return chain;
  };

  const verificationItemsChain = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => Promise.resolve(state.verification_items);
    return chain;
  };

  return {
    db: {
      select: vi.fn((projection?: Record<string, unknown>) => {
        const keys = Object.keys(projection ?? {});
        if (keys.length === 1 && keys[0] === 'metadata') return orgChain();
        if (keys.includes('item_private_state')) return itemsChain();
        if (keys.includes('fields')) return verificationItemsChain();
        return listChain();
      }),
    },
  };
});

import { aggregator_export } from '../export.js';

const sample = (overrides: Record<string, unknown> = {}) => ({
  itemId: 'itm_1',
  itemNetwork: 'blue_dot',
  itemDomain: 'seeker',
  itemType: 'profile_1.0',
  ownerUserId: 'usr_1',
  displayName: 'Test User',
  onboardedByOrgId: 'org_bbmp',
  onboardedVia: 'bulk',
  profileStatus: 'active',
  profileCompletionPct: 80,
  profileCreatedAt: new Date('2026-05-01T00:00:00Z'),
  profileLastUpdatedAt: new Date('2026-05-20T00:00:00Z'),
  ageDays: 30,
  initiated: { create: 2, accept: 1, reject: 1, cancel: 0 },
  received: { create: 0, accept: 3, reject: 0, cancel: 0 },
  lastInitiatedAt: {
    create: '2026-05-01T00:00:00.000Z',
    accept: '2026-05-18T00:00:00.000Z',
    reject: '2026-05-19T00:00:00.000Z',
  },
  lastReceivedAt: { accept: '2026-05-20T00:00:00.000Z' },
  actionableTags: ['no_recent_activity'],
  lastComputedAt: new Date(),
  itemPrivateState: { secret: 'should-never-leak' },
  ...overrides,
});

const buildApp = async (acting?: {
  org_id?: string;
  org_type?: 'aggregator' | 'network_service';
}) => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { acting_org: unknown }).acting_org = {
      org_id: acting?.org_id ?? 'org_bbmp',
      org_type: acting?.org_type ?? 'aggregator',
      service_user_id: 'svc_aggregator_dpg',
    };
  });
  await app.register(aggregator_export);
  return app;
};

const EXPECTED_HEADER =
  'profile_item_id,user_id,item_network,item_domain,item_type,name,onboarded_via,' +
  'profile_status,profile_completion_pct,profile_created_at,profile_last_updated_at,' +
  'age_days,initiated_create,initiated_accept,initiated_reject,initiated_cancel,' +
  'received_create,received_accept,received_reject,received_cancel,' +
  'last_initiated_create_at,last_initiated_accept_at,last_initiated_reject_at,last_initiated_cancel_at,' +
  'last_received_create_at,last_received_accept_at,last_received_reject_at,last_received_cancel_at,' +
  'actionable_tags,verification_status,verified_fields,verified_at';

describe('GET /aggregator/dashboard/export', () => {
  beforeEach(() => {
    state.org_metadata = JSON.stringify({ domains: ['seeker'] });
    state.list_pages = [];
    state.staleness_calls = [];
    state.network_cfg = null;
    state.item_rows = [];
    state.items_throw = false;
    state.decrypt_merge = {};
    state.verification_on = false;
    state.verification_items = [];
    state.current_rows = new Map();
  });

  it('fills the verification columns from items and the signing time of the active row', async () => {
    state.verification_on = true;
    state.list_pages = [[sample(), sample({ itemId: 'itm_2' })]];
    state.verification_items = [
      { itemId: 'itm_1', status: 'verified', fields: ['dob', 'name'] },
      { itemId: 'itm_2', status: 'pending', fields: ['name'] },
    ];
    state.current_rows = new Map([
      ['itm_1', { recordStatus: 'active', issuedAt: new Date('2026-11-01T10:00:00Z'), signatureCheckedAt: new Date('2026-12-09T10:00:00Z') }],
      ['itm_2', { recordStatus: 'pending', issuedAt: null, signatureCheckedAt: null }],
    ]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    const [, first, second] = res.body.trim().split('\n');
    expect(first?.split(',').slice(-3)).toEqual(['verified', 'dob;name', '2026-12-09T10:00:00.000Z']);
    expect(second?.split(',').slice(-3)).toEqual(['pending', 'name', '']);
  });

  it('leaves the verification columns empty where verification is off', async () => {
    state.list_pages = [[sample()]];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    const [, first] = res.body.trim().split('\n');
    expect(first?.split(',').slice(-3)).toEqual(['', '', '']);
  });

  it('403 NOT_AGGREGATOR for network_service caller', async () => {
    const app = await buildApp({ org_type: 'network_service' });
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('NOT_AGGREGATOR');
    expect(state.staleness_calls).toHaveLength(0);
  });

  it('400 NO_DOMAINS_CONFIGURED when org.metadata is null', async () => {
    state.org_metadata = null;
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('NO_DOMAINS_CONFIGURED');
    expect(state.staleness_calls).toHaveLength(0);
  });

  it('400 NO_DOMAINS_CONFIGURED when domains array is empty', async () => {
    state.org_metadata = JSON.stringify({ domains: [] });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('NO_DOMAINS_CONFIGURED');
  });

  it('400 DOMAIN_NOT_CONFIGURED when ?domain= is not in scope', async () => {
    state.org_metadata = JSON.stringify({ domains: ['seeker'] });
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/dashboard/export?domain=provider',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('DOMAIN_NOT_CONFIGURED');
    expect(state.staleness_calls).toHaveLength(0);
  });

  it('200 returns text/csv with attachment header using items_ prefix', async () => {
    state.list_pages = [[sample()]];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(
      /attachment; filename="items_/,
    );
  });

  it('header line matches the 32-column COLUMNS list', async () => {
    state.list_pages = [[sample()]];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    const lines = res.body.trim().split('\n');
    expect(lines[0]).toBe(EXPECTED_HEADER);
    expect(lines[0].split(',')).toHaveLength(32);
  });

  it('CSV body has header row + one data row for single-domain caller', async () => {
    state.list_pages = [[sample()]];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    const lines = res.body.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('seeker');
    expect(lines[1]).toContain('profile_1.0');
    expect(lines[1]).toContain('active');
    expect(lines[1]).toContain('2026-05-01T00:00:00.000Z');
    expect(lines[1]).toContain('Test User');
  });

  it('multi-domain export streams rows for every configured domain (sorted by domain)', async () => {
    state.org_metadata = JSON.stringify({ domains: ['seeker', 'provider'] });
    // Mock returns rows already ordered by (item_domain, item_id) — provider
    // sorts before seeker alphabetically.
    state.list_pages = [
      [
        sample({
          itemId: 'itm_prov_1',
          itemDomain: 'provider',
          itemType: 'job_1.0',
        }),
        sample({ itemId: 'itm_seek_1', itemDomain: 'seeker' }),
      ],
    ];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.statusCode).toBe(200);
    const lines = res.body.trim().split('\n');
    expect(lines).toHaveLength(3); // header + 2 data
    expect(lines[1]).toContain('provider');
    expect(lines[2]).toContain('seeker');
    // Both domains had staleness refreshed in parallel.
    expect(state.staleness_calls).toEqual([
      { org_id: 'org_bbmp', domain: 'seeker', force: false },
      { org_id: 'org_bbmp', domain: 'provider', force: false },
    ]);
  });

  it('?domain=seeker narrows scope to one domain', async () => {
    state.org_metadata = JSON.stringify({ domains: ['seeker', 'provider'] });
    state.list_pages = [[sample({ itemId: 'itm_seek_only' })]];
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/dashboard/export?domain=seeker',
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('seeker');
    // Only seeker had staleness refreshed.
    expect(state.staleness_calls).toEqual([
      { org_id: 'org_bbmp', domain: 'seeker', force: false },
    ]);
  });

  it('?refresh=true passes force=true to check_and_refresh_if_stale', async () => {
    state.list_pages = [[]];
    const app = await buildApp();
    await app.inject({ method: 'GET', url: '/dashboard/export?refresh=true' });
    expect(state.staleness_calls).toHaveLength(1);
    expect(state.staleness_calls[0]).toEqual({
      org_id: 'org_bbmp',
      domain: 'seeker',
      force: true,
    });
  });

  it('?status=active filter passes through (test verifies route accepts it)', async () => {
    state.list_pages = [[sample({ profileStatus: 'active' })]];
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/dashboard/export?status=active',
    });
    expect(res.statusCode).toBe(200);
    const lines = res.body.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('active');
  });

  it('CSV escapes commas, quotes, and newlines via double-quotes', async () => {
    state.list_pages = [
      [
        sample({
          itemDomain: 'seeker',
          profileStatus: 'has "quotes"',
          actionableTags: ['line\nbreak', 'normal'],
        }),
      ],
    ];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.body).toContain('"has ""quotes"""');
    expect(res.body).toContain('"line\nbreak|normal"');
  });

  it('actionable_tags array is pipe-joined', async () => {
    state.list_pages = [
      [
        sample({
          actionableTags: ['missing_phone_number', 'no_recent_activity'],
        }),
      ],
    ];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.body).toContain('missing_phone_number|no_recent_activity');
  });

  it('empty results: just the header row', async () => {
    state.list_pages = [[]];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    const lines = res.body.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(EXPECTED_HEADER);
  });

  it('paginates: stops when rows.length < PAGE_SIZE', async () => {
    const page1 = Array.from({ length: 5 }, (_, i) =>
      sample({ itemId: `itm_${i}` }),
    );
    state.list_pages = [page1];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    const lines = res.body.trim().split('\n');
    expect(lines).toHaveLength(6); // 1 header + 5 data rows
  });

  it('passes acting_org.org_id + each domain to check_and_refresh_if_stale', async () => {
    state.org_metadata = JSON.stringify({ domains: ['seeker', 'provider'] });
    state.list_pages = [[]];
    const app = await buildApp({ org_id: 'org_xyz', org_type: 'aggregator' });
    await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(state.staleness_calls).toEqual([
      { org_id: 'org_xyz', domain: 'seeker', force: false },
      { org_id: 'org_xyz', domain: 'provider', force: false },
    ]);
  });

  it('item_private_state is never written to the CSV body', async () => {
    state.list_pages = [
      [sample({ itemPrivateState: { secret: 'should-never-leak' } })],
    ];
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.body).not.toContain('should-never-leak');
    expect(res.body).not.toContain('item_private_state');
  });

  it('resolves a private display name into the CSV name column', async () => {
    state.network_cfg = {
      domains: [
        {
          id: 'seeker',
          card: { title_field: 'beneficiary_name' },
          item_schemas: {
            'profile_1.0': { properties: { beneficiary_name: { private: true } } },
          },
        },
      ],
    };
    state.list_pages = [[sample({ displayName: 'itm_1' })]];
    state.item_rows = [
      {
        item_id: 'itm_1',
        item_type: 'profile_1.0',
        item_state: { beneficiary_name: 'R***' },
        item_private_state: 'v1:blob',
      },
    ];
    state.decrypt_merge = { beneficiary_name: 'Ravi Kumar' };

    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Ravi Kumar');
    expect(res.body).not.toContain(',itm_1,bulk'); // name column not the item_id
  });

  it('completes the full CSV with precomputed names when the items lookup fails', async () => {
    state.network_cfg = {
      domains: [
        {
          id: 'seeker',
          card: { title_field: 'beneficiary_name' },
          item_schemas: {
            'profile_1.0': { properties: { beneficiary_name: { private: true } } },
          },
        },
      ],
    };
    const page = Array.from({ length: 3 }, (_, i) => sample({ itemId: `itm_${i}` }));
    state.list_pages = [page];
    state.items_throw = true;

    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/dashboard/export' });
    expect(res.statusCode).toBe(200);
    // The stream must not truncate mid-CSV: every row present, names fall
    // back to the precomputed display_name.
    const lines = res.body.trim().split('\n');
    expect(lines).toHaveLength(4); // header + 3 rows
    expect(res.body).toContain('Test User');
  });
});

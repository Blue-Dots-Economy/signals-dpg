import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { signalsSearchConfig } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

/**
 * GET /api/v1/action/fetch (C118): a row whose other side is on another
 * exchange carries `exchange` (the other exchange's id); local rows do not.
 * Same scaffolding as fetch_actions.enrich.test.ts.
 */

const { peers } = vi.hoisted(() => ({ peers: new Map<string, string>() }));
vi.mock('@/services/actions/exchange_peer', () => ({
  exchangePeerOf: vi.fn(async (row: { action_id: string }) => peers.get(row.action_id) ?? null),
}));
vi.mock('@/config', () => ({
  signalsSearchConfig: { exchange_network_id: '' },
  apiConfig: {
    domain: 'http://source.local',
    port: 3000,
    served_domains: [],
    network_config_source: 'local',
    network_config_local_file: '',
    network_config_urls: [],
    allow_extra_schema_data: true,
    schema_registry_url: '',
  },
  authConfig: {
    secret: 'test-secret',
    middleware_enabled: false,
    url: 'http://source.local/api/auth',
    create_test_otp: false,
  },
  matchScoreConfig: { provider: 'noop', signals_search: {} },
  getCurrentApiBaseUrl: () => 'http://source.local',
  instance: { INSTANCE_NAME: 'test', INSTANCE_ENV: 'development' },
  api: { API_DOMAIN: 'http://source.local', API_PORT: 3000 },
  auth: {},
  databases: {},
  matchScore: {},
  notification: {},
  networkRuntime: {},
  schemaRegistry: {},
}));

vi.mock('@/routes/auth/create_auth', () => ({
  authInstance: {
    api: { getSession: vi.fn(async () => null) },
    handler: vi.fn(),
  },
}));

vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: vi.fn(async () => {}),
  auth_middleware: vi.fn(async () => {}),
}));

const NETWORK = 'net1';
const DOMAIN = 'dom1';
const ITEM_TYPE = 'type1';

// A single reused network config: `looking_for` is a declared, non-private,
// array-valued facet field; `secret_field` is declared but private — the
// no-leak assertion (facet_guard.test.ts's same convention) filters on it
// and expects it to have zero effect, never a 400.
const NETWORK_CONFIG = {
  id: NETWORK,
  domains: [
    {
      id: DOMAIN,
      item_schemas: {
        [ITEM_TYPE]: {
          type: 'object',
          properties: {
            looking_for: { type: 'array', items: { type: 'string' } },
            secret_field: { type: 'string', private: true },
          },
        },
      },
    },
  ],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any;

vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => NETWORK_CONFIG),
}));

type CallRecord = {
  where: unknown[];
  orderBy: unknown[][];
  limit?: number;
  offset?: number;
};

const dbState: {
  selectResults: unknown[][];
  calls: CallRecord[];
} = { selectResults: [], calls: [] };

let selectCallCount = 0;

function makeChain(result: unknown[]) {
  const record: CallRecord = { where: [], orderBy: [] };
  dbState.calls.push(record);
  const node: Record<string, unknown> = {
    from: vi.fn(() => node),
    where: vi.fn((cond: unknown) => {
      record.where.push(cond);
      return node;
    }),
    orderBy: vi.fn((...args: unknown[]) => {
      record.orderBy.push(args);
      return node;
    }),
    limit: vi.fn((n: number) => {
      record.limit = n;
      return node;
    }),
    offset: vi.fn((n: number) => {
      record.offset = n;
      return node;
    }),
    then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
      Promise.resolve(result).then(resolve, reject),
    catch: (reject: (e: unknown) => void) => Promise.resolve(result).catch(reject),
  };
  return node;
}

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: vi.fn(() => {
      const result = dbState.selectResults[selectCallCount] ?? [];
      selectCallCount++;
      return makeChain(result);
    }),
  },
}));

const { fetch_actions } = await import('../fetch_actions');

const USER_ID = 'user_1';
const OTHER_USER = 'user_other';

const MY_ITEM_ID = '10000000-0000-4000-8000-000000000001';
const MATCH_ITEM_ID = '20000000-0000-4000-8000-000000000002';
const NOMATCH_ITEM_ID = '30000000-0000-4000-8000-000000000003';
const FAR_ITEM_ID = '40000000-0000-4000-8000-000000000004';

const ACTION_1 = '51000000-0000-4000-8000-000000000001'; // counterparty MATCH_ITEM — near, matches facet
const ACTION_2 = '52000000-0000-4000-8000-000000000002'; // counterparty NOMATCH_ITEM — no location, doesn't match facet
const ACTION_3 = '53000000-0000-4000-8000-000000000003'; // counterparty FAR_ITEM — far, no facet check

function makeActionRow(overrides: Record<string, unknown> = {}) {
  return {
    action_type: 'connect',
    partition_network: NETWORK,
    action_id: ACTION_1,
    action_status: 'created',
    update_count: 0,
    source_item_network: NETWORK,
    source_item_domain: DOMAIN,
    source_item_type: ITEM_TYPE,
    source_item_id: MATCH_ITEM_ID,
    source_item_instance_url: 'http://source.local',
    source_item_owner: OTHER_USER,
    target_item_network: NETWORK,
    target_item_domain: DOMAIN,
    target_item_type: ITEM_TYPE,
    target_item_id: MY_ITEM_ID,
    target_item_instance_url: 'http://source.local',
    target_item_owner: USER_ID,
    performed_by_org_id: null,
    performed_by_service_user_id: null,
    requirements_snapshot: {},
    remarks: null,
    match_score: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function makeItemRow(overrides: Record<string, unknown> = {}) {
  return {
    item_id: MY_ITEM_ID,
    item_network: NETWORK,
    item_domain: DOMAIN,
    item_type: ITEM_TYPE,
    item_state: {},
    item_locations: [] as Array<{ lat: number; lng: number }>,
    item_private_state: null,
    lifecycle_status: 'live',
    ...overrides,
  };
}

const MY_ITEM = makeItemRow({
  item_id: MY_ITEM_ID,
  item_locations: [{ lat: 0, lng: 0 }],
});
// ~111m from MY_ITEM.
const MATCH_ITEM = makeItemRow({
  item_id: MATCH_ITEM_ID,
  item_state: { looking_for: ['maths', 'science'], secret_field: 'TOPSECRET' },
  item_locations: [{ lat: 0.001, lng: 0 }],
});
// No location at all — doesn't match the 'maths' facet either.
const NOMATCH_ITEM = makeItemRow({
  item_id: NOMATCH_ITEM_ID,
  item_state: { looking_for: ['science'] },
  item_locations: [],
});
// ~111km from MY_ITEM — farther than MATCH_ITEM, but still a real distance.
const FAR_ITEM = makeItemRow({
  item_id: FAR_ITEM_ID,
  item_state: { looking_for: ['maths'] },
  item_locations: [{ lat: 1, lng: 0 }],
});


async function buildApp(user: { id: string }): Promise<FastifyInstance> {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: typeof user }).user = user;
  });
  await app.register(fetch_actions);
  await app.ready();
  return app;
}

beforeEach(() => {
  dbState.selectResults = [];
  dbState.calls = [];
  selectCallCount = 0;
  peers.clear();
});

describe('GET /api/v1/action/fetch — exchange tag (C118)', () => {
  it('tags a row from another exchange with that exchange\'s id and leaves a local row untagged', async () => {
    peers.set(ACTION_1, 'exchange-a.local');
    dbState.selectResults = [
      [{ count: 2 }],
      [
        makeActionRow({ action_id: ACTION_1, source_item_network: 'exchange-a.local', source_item_owner: 'ref_abc' }),
        makeActionRow({ action_id: ACTION_2, source_item_id: NOMATCH_ITEM_ID }),
      ],
      [MY_ITEM, MATCH_ITEM, NOMATCH_ITEM],
    ];
    const res = await (await buildApp({ id: USER_ID })).inject({ method: 'GET', url: '/fetch' });

    expect(res.statusCode).toBe(200);
    const byId = new Map(res.json().actions.map((a: { action_id: string }) => [a.action_id, a]));
    expect(byId.get(ACTION_1)).toMatchObject({ exchange: 'exchange-a.local' });
    expect(byId.get(ACTION_2)).not.toHaveProperty('exchange');
  });

  it('tags a copy row on the acting exchange', async () => {
    peers.set(ACTION_1, 'exchange-b.local');
    dbState.selectResults = [
      [{ count: 1 }],
      [
        makeActionRow({
          action_id: ACTION_1,
          source_item_owner: USER_ID,
          source_item_id: MY_ITEM_ID,
          target_item_owner: 'system',
          target_item_id: MATCH_ITEM_ID,
          target_item_network: 'exchange-b.local',
        }),
      ],
      [MY_ITEM, MATCH_ITEM],
    ];
    const res = await (await buildApp({ id: USER_ID })).inject({ method: 'GET', url: '/fetch' });
    expect(res.json().actions[0]).toMatchObject({ exchange: 'exchange-b.local' });
  });

  it("names a copy from this exchange's own schema, since its stored network has no config here", async () => {
    signalsSearchConfig.exchange_network_id = NETWORK;
    const named = {
      ...NETWORK_CONFIG,
      domains: [{ id: DOMAIN, item_schemas: { [ITEM_TYPE]: { display_name_field: 'company', properties: {} } } }],
    };
    vi.mocked(getNetworkConfigById).mockImplementation(async (id: string) => {
      if (id === NETWORK) return named;
      throw new Error(`no config for ${id}`);
    });
    try {
      dbState.selectResults = [
        [{ count: 1 }],
        [
          makeActionRow({
            action_id: ACTION_1,
            source_item_owner: USER_ID,
            source_item_id: MY_ITEM_ID,
            target_item_owner: 'system',
            target_item_id: MATCH_ITEM_ID,
            target_item_network: 'exchange-b.local',
          }),
        ],
        [MY_ITEM, { ...MATCH_ITEM, item_network: 'exchange-b.local', item_state: { company: 'R25 Test Bakery' } }],
      ];
      const res = await (await buildApp({ id: USER_ID })).inject({ method: 'GET', url: '/fetch' });
      expect(res.statusCode).toBe(200);
      expect(res.json().actions[0]).toMatchObject({ target_item_name: 'R25 Test Bakery' });
    } finally {
      signalsSearchConfig.exchange_network_id = '';
      vi.mocked(getNetworkConfigById).mockImplementation(async () => NETWORK_CONFIG);
    }
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

/**
 * POST /api/v1/action/perform on a copy of another exchange's record (R2.1 S3):
 * Exchange Adapter only, behind EXCHANGE_ACTIONS_ENABLED, copy row recorded and
 * the prepared request returned instead of a peer call. Same scaffolding as
 * perform_action.test.ts; the copy service is mocked here and exercised against
 * Postgres in exchange_copy.integration.test.ts.
 */

// --- mock @/config so the env-validating loadEnv() never runs in tests ---
const { exchangeConfigState, copyMocks } = vi.hoisted(() => ({
  exchangeConfigState: { exchange_network_id: 'blue_dot', exchange_actions_enabled: true },
  copyMocks: {
    find: vi.fn(),
    create: vi.fn(),
    gate: vi.fn(async () => ({ channel: 'self', age: 'adult', guardian: 'not_required' })),
    adapter: vi.fn(async () => false),
    version: vi.fn<(...args: unknown[]) => Promise<number | null>>(async () => 1),
  },
}));

vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: copyMocks.version }));

vi.mock('@/services/actions/exchange_copy', () => ({
  findExchangeCopyTarget: copyMocks.find,
  createCopyAction: copyMocks.create,
  exchangeGateFor: copyMocks.gate,
}));
vi.mock('@/utils/exchange_adapter_caller', () => ({ isExchangeAdapterCaller: copyMocks.adapter }));

vi.mock('@/config', () => ({
  apiConfig: {
    domain: 'http://source.local',
    port: 3000,
    served_domains: [],
    network_config_source: 'local',
    network_config_local_file: '',
    network_config_urls: [],
    allow_extra_schema_data: true,
    bulk_max_items: 100,
    schema_registry_url: '',
  },
  // The proxy now signs its outbound peer call (AUTH-VULN-05), so the mocked
  // config must carry the signing material or buildPeerHeaders throws.
  peerConfig: {
    shared_secret: 'c'.repeat(48),
    auth_mode: 'permissive',
    token_window_seconds: 300,
  },
  authConfig: {
    secret: 'test-secret',
    middleware_enabled: false,
    url: 'http://source.local/api/auth',
    create_test_otp: false,
  },
  matchScoreConfig: { provider: 'noop', signals_search: {} },
  // No exchange network: actions on copies are covered in perform_action.exchange.test.ts.
  signalsSearchConfig: exchangeConfigState,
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

// --- mock @/routes/auth/create_auth so the auth_middleware import chain
//     doesn't try to resolve @dpg/auth at module load time ---
vi.mock('@/routes/auth/create_auth', () => ({
  authInstance: {
    api: {
      getSession: vi.fn(async () => null),
    },
    handler: vi.fn(),
  },
}));

// --- mock the auth middleware itself so the auth path is a no-op in tests ---
vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: vi.fn(async () => {}),
  auth_middleware: vi.fn(async () => {}),
}));

// --- mock @api/db/postgres/drizzle_config: db.select for onboarded_by lookup ---
const dbState: {
  userRows: Array<{ id: string; onboardedByOrgId: string | null }>;
} = {
  userRows: [],
};

vi.mock('@api/db/postgres/drizzle_config', () => {
  // The route does TWO selects via db.select():
  //   (a) `resolve_acting_actor` looks up user.onboarded_by_org_id (only
  //       when acting_org is aggregator) — returns dbState.userRows.
  //   (b) `fetchLocalItemSnapshot` is itself mocked below, so the second
  //       select is never actually invoked through this mock. We still
  //       toggle to keep the mock shape generic, but the only call we
  //       care about returns userRows.
  return {
    db: {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => Promise.resolve(dbState.userRows)),
          })),
        })),
      })),
    },
  };
});

// --- mock fetch() so the proxy hop returns a deterministic response ---
const fetchCalls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
const fetchResponse: { status: number; body: Record<string, unknown> } = {
  status: 201,
  body: {
    action_id: '00000000-0000-0000-0000-000000000001',
    action_type: 'apply',
    action_status: 'created',
    update_count: 0,
    source_item_id: '11111111-1111-4111-8111-111111111111',
    target_item_id: '22222222-2222-4222-8222-222222222222',
  },
};
vi.stubGlobal(
  'fetch',
  vi.fn(async (url: string | URL, init: RequestInit) => {
    fetchCalls.push({
      url: String(url),
      body: JSON.parse(init.body as string),
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify(fetchResponse.body), {
      status: fetchResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }),
);

// --- mock helpers from action_event_runtime: only fetchLocalItemSnapshot is on the perform path ---
const { fetchLocalItemSnapshotMock } = vi.hoisted(() => ({
  fetchLocalItemSnapshotMock: vi.fn(async () => ({
    created_by: 'usr_agg_owned',
    item_id: 'src_item_1',
    item_locations: [],
    private_state: {},
    lifecycle_status: 'live',
  })),
}));

vi.mock('@/utils/action_event_runtime', async () => {
  const actual =
    await vi.importActual<typeof import('@/utils/action_event_runtime')>(
      '@/utils/action_event_runtime',
    );
  return {
    ...actual,
    fetchLocalItemSnapshot: fetchLocalItemSnapshotMock,
  };
});

// --- mock served domain guard so the test isn't sensitive to env config ---
vi.mock('@/utils/served_domain_guard', () => ({
  isServedDomainBinding: () => true,
  replyForUnservedDomain: vi.fn(),
}));

// --- mock network config + interaction lookup ---
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => ({
    domains: [{ id: 'provider' }],
    instances: [
      { domain_id: 'provider', instance_url: 'http://target.local' },
    ],
  })),
}));

// --- mock the U18 guardian gate: this suite is all adult/ungated traffic, so
// it always resolves `not_required` (matching the real gate's behavior for
// these fixtures — 'seeker' never appears as a `guardian_consent_required`
// domain above). Mocked at this seam (not the deeper otp/redis primitives) so
// this unit test doesn't need a real Redis client, mirroring how the other
// deps on this route are already mocked above.
vi.mock('@/services/guardian_action_gate', () => ({
  guardianActionGate: vi.fn(async () => ({ status: 'not_required' })),
  // Bulk pre-pass (#393): default resolves an empty map (no gated subset). The
  // external-channel test asserts it is never called (pre-pass skipped when
  // request.acting_org is set, #450).
  guardianBulkActionGate: vi.fn(async () => new Map()),
  // Defaults to null (adult/ungated proceed); U18 tests override it per-case
  // with a real BulkItemFailure so runBulk records the per-item error.
  guardianGateFailure: vi.fn(() => null),
}));

vi.mock('@dpg/schemas', async () => {
  const actual =
    await vi.importActual<typeof import('@dpg/schemas')>('@dpg/schemas');
  return {
    ...actual,
    getActionInteraction: vi.fn(() => ({
      requirement_schema: {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      reveals_pii_on_status: [],
    })),
    validateAgainstJsonSchema: vi.fn(),
    mergeItemStateWithPrivate: vi.fn((a: any) => a),
    projectPrivateStateForSchema: vi.fn(() => ({})),
  };
});

// Imported after mocks.
import { perform_action } from '../perform_action.js';
import { BulkItemFailure } from '@/utils/bulk_runner';
import {
  guardianActionGate,
  guardianBulkActionGate,
  guardianGateFailure,
} from '@/services/guardian_action_gate';

// Valid v4 UUIDs (the "4" in the third group and "8/9/a/b" in the fourth
// satisfy z.uuid() across zod variants that gate on the variant nibble).
const SRC_ITEM_ID = '11111111-1111-4111-8111-111111111111';
const TGT_ITEM_ID = '22222222-2222-4222-8222-222222222222';

const VALID_BODY = {
  action_type: 'apply',
  source_item: {
    item_network: 'blue_dot',
    item_domain: 'seeker',
    item_type: 'profile_1.0',
    item_id: SRC_ITEM_ID,
  },
  target_item: {
    item_network: 'blue_dot',
    item_domain: 'provider',
    item_type: 'job_posting_1.0',
    item_id: TGT_ITEM_ID,
    item_instance_url: 'http://target.local',
  },
  requirements_snapshot: {},
};

const buildApp = (
  acting_org?: any,
  request_user: { id: string } = { id: 'usr_agg_owned' },
): FastifyInstance => {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    (req as any).user = request_user;
    if (acting_org) (req as any).acting_org = acting_org;
  });
  app.register(perform_action);
  return app;
};

const COPY_TARGET = {
  exchangeNetwork: 'blue_dot',
  peer: 'exchange-b.local',
  createdBy: 'system',
  instanceUrl: 'http://b.example',
};
const CONSENT = { acknowledged: true as const, version: 1, brand: null };
const COPY_BODY = {
  ...VALID_BODY,
  consent: CONSENT,
  target_item: { ...VALID_BODY.target_item, item_network: 'exchange-b.local', item_instance_url: 'http://b.example' },
};
const COPY_RESULT = {
  action_id: '33333333-3333-4333-8333-333333333333',
  action_type: 'apply',
  action_status: 'requested',
  update_count: 0,
  source_item_id: SRC_ITEM_ID,
  target_item_id: TGT_ITEM_ID,
  exchange: { peer: 'exchange-b.local', request: { action_type: 'apply', source_item_owner: 'ref' } },
};

describe('POST /api/v1/action/perform — target is a copy of another exchange\'s record', () => {
  beforeEach(() => {
    fetchCalls.length = 0;
    exchangeConfigState.exchange_actions_enabled = true;
    copyMocks.find.mockReset().mockResolvedValue(COPY_TARGET);
    copyMocks.create.mockReset().mockResolvedValue(COPY_RESULT);
    copyMocks.adapter.mockReset().mockResolvedValue(true);
    copyMocks.version.mockReset().mockResolvedValue(1);
    fetchLocalItemSnapshotMock.mockResolvedValue({
      created_by: 'usr_agg_owned',
      item_id: 'src_item_1',
      item_locations: [],
      private_state: {},
      lifecycle_status: 'live',
    });
  });

  it('refuses EXCHANGE_ROUTE_REQUIRED when the call did not come through the Adapter', async () => {
    copyMocks.adapter.mockResolvedValue(false);
    const res = await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(res.statusCode).toBe(422);
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'EXCHANGE_ROUTE_REQUIRED' });
    expect(copyMocks.create).not.toHaveBeenCalled();
    expect(fetchCalls).toHaveLength(0);
  });

  it('refuses before the guardian gate, so no guardian OTP is sent for it', async () => {
    copyMocks.adapter.mockResolvedValue(false);
    vi.mocked(guardianActionGate).mockClear();
    await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(vi.mocked(guardianActionGate)).not.toHaveBeenCalled();
  });

  it('refuses EXCHANGE_ACTIONS_DISABLED while the setting is off', async () => {
    exchangeConfigState.exchange_actions_enabled = false;
    const res = await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'EXCHANGE_ACTIONS_DISABLED' });
    expect(copyMocks.create).not.toHaveBeenCalled();
  });

  it('records the copy row and returns the prepared request, with no peer call', async () => {
    const res = await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(res.statusCode).toBe(201);
    expect(res.json().results[0]).toMatchObject({
      status: 'success',
      action_status: 'requested',
      exchange: { peer: 'exchange-b.local', request: { source_item_owner: 'ref' } },
    });
    expect(fetchCalls).toHaveLength(0);
    expect(copyMocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerUserId: 'usr_agg_owned',
        copy: COPY_TARGET,
        source: expect.objectContaining({ item_instance_url: 'http://source.local' }),
        target: expect.objectContaining({ item_network: 'exchange-b.local', item_instance_url: 'http://b.example' }),
        gate: { channel: 'self', age: 'adult', guardian: 'not_required' },
        consent: CONSENT,
        consentVersion: 1,
      }),
    );
  });

  it('needs the exchange_initiate acknowledgment: without it CONSENT_REQUIRED, nothing recorded, no OTP', async () => {
    vi.mocked(guardianActionGate).mockClear();
    const res = await buildApp().inject({
      method: 'POST',
      url: '/perform',
      payload: { ...COPY_BODY, consent: undefined },
    });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'CONSENT_REQUIRED' });
    expect(copyMocks.create).not.toHaveBeenCalled();
    expect(vi.mocked(guardianActionGate)).not.toHaveBeenCalled();
  });

  it('resolves the exchange_initiate version on the server, from the source network and brand', async () => {
    copyMocks.version.mockResolvedValue(4);
    await buildApp().inject({
      method: 'POST',
      url: '/perform',
      payload: { ...COPY_BODY, consent: { ...CONSENT, version: 99, brand: 'upsdm' } },
    });
    expect(copyMocks.version).toHaveBeenCalledWith({
      network: 'blue_dot',
      brand: 'upsdm',
      category: 'action',
      actionType: 'apply',
      stage: 'exchange_initiate',
    });
    expect(copyMocks.create).toHaveBeenCalledWith(expect.objectContaining({ consentVersion: 4 }));
  });

  it('refuses CONSENT_VERSION_UNCONFIGURED when the action type has no exchange_initiate statement', async () => {
    copyMocks.version.mockResolvedValue(null);
    const res = await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'CONSENT_VERSION_UNCONFIGURED' });
    expect(copyMocks.create).not.toHaveBeenCalled();
  });

  it('checks the interaction on the exchange network, not on the holding exchange\'s id', async () => {
    const { getActionInteraction } = await import('@dpg/schemas');
    vi.mocked(getActionInteraction).mockClear();
    await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(vi.mocked(getActionInteraction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ toNetwork: 'blue_dot', toDomain: 'provider' }),
    );
  });

  it('keeps A\'s own checks: a source the user does not own is refused before anything is recorded', async () => {
    fetchLocalItemSnapshotMock.mockResolvedValue({
      created_by: 'someone_else',
      item_id: 'src_item_1',
      item_locations: [],
      private_state: {},
      lifecycle_status: 'live',
    });
    const res = await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(res.json().results[0]).toMatchObject({ error: 'SOURCE_ITEM_NOT_OWNED_BY_ACTOR' });
    expect(copyMocks.create).not.toHaveBeenCalled();
  });

  it('passes a pair-cap refusal through as ACTION_LIMIT_REACHED', async () => {
    copyMocks.create.mockRejectedValue(new BulkItemFailure('ACTION_LIMIT_REACHED', 'open'));
    const res = await buildApp().inject({ method: 'POST', url: '/perform', payload: COPY_BODY });
    expect(res.json().results[0]).toMatchObject({ error: 'ACTION_LIMIT_REACHED' });
  });

  it('leaves a local target on the existing path', async () => {
    copyMocks.find.mockResolvedValue(null);
    const res = await buildApp().inject({ method: 'POST', url: '/perform', payload: VALID_BODY });
    expect(res.statusCode).toBe(201);
    expect(fetchCalls).toHaveLength(1);
    expect(res.json().results[0].exchange).toBeUndefined();
  });
});

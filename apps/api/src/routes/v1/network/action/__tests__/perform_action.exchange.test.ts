import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

/**
 * POST /api/v1/network/action/perform from the Exchange Adapter (R2.1 S4, R2.3
 * S8): `action_id` and `exchange_gate` only from the Adapter, a repeat gets the
 * stored action, a reused id of another action is refused, the channel rule is
 * re-checked, and no consent row is written for another exchange's user.
 */

const { BASE_URL, state, adapterCaller, actionsOn, insertedTables, insertedValues } = vi.hoisted(() => ({
  BASE_URL: 'http://b.local',
  state: {
    stored: [] as Array<Record<string, unknown>>,
    /** Answers for the next stored-action lookups, in order; then `stored`. */
    lookups: [] as Array<Array<Record<string, unknown>>>,
    gatedDomains: [] as string[],
    insertError: undefined as unknown,
  },
  adapterCaller: vi.fn(async () => true),
  actionsOn: vi.fn(() => true),
  insertedTables: [] as unknown[],
  insertedValues: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/middleware/exchange_adapter_guard', () => ({
  peer_or_exchange_adapter_guard: vi.fn(async () => {}),
}));
vi.mock('@/utils/exchange_adapter_caller', () => ({ isExchangeAdapterCaller: adapterCaller }));
vi.mock('@/services/actions/exchange_lookup', () => ({ exchangeActionsOn: actionsOn }));
vi.mock('@/middleware/peer_instance_guard', () => ({
  peer_instance_guard: async () => {},
  peer_instance_guard_strict: async () => {},
}));
vi.mock('@/config', () => ({
  apiConfig: { domain: BASE_URL, port: 3000, served_domains: [], allow_extra_schema_data: true, bulk_max_items: 100, schema_registry_url: '' },
  getCurrentApiBaseUrl: () => BASE_URL,
  instance: { INSTANCE_NAME: 'test', INSTANCE_ENV: 'development' },
  notification: {},
}));
vi.mock('@/notifications/notify_actions', () => ({ dispatchActionNotifications: vi.fn(async () => undefined) }));
vi.mock('@/services/actions/compute_match_score', () => ({ computeActionMatchScore: vi.fn(async () => null) }));
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => ({
    id: 'blue_dot',
    domains: [
      { id: 'provider' },
      { id: 'seeker', guardian_consent_required: state.gatedDomains.includes('seeker') },
    ],
  })),
}));
vi.mock('@/utils/served_domain_guard', () => ({
  isServedDomainBinding: vi.fn(() => true),
  replyForUnservedDomain: vi.fn(),
}));
vi.mock('@/utils/action_event_runtime', async () => {
  const actual = await vi.importActual<typeof import('@/utils/action_event_runtime')>('@/utils/action_event_runtime');
  return {
    ...actual,
    // Only the target is on this instance: the source is another exchange's.
    isCurrentInstanceItem: vi.fn((item: { item_instance_url: string }) => item.item_instance_url === BASE_URL),
    fetchLocalItemSnapshot: vi.fn(async (_db: unknown, item: { item_id: string }) => ({
      created_by: 'usr_provider',
      item_id: item.item_id,
      item_instance_url: BASE_URL,
      item_schema_url: 'https://schemas.test/job_posting_1.0.json',
      item_locations: [],
      lifecycle_status: 'live',
      private_state: {},
    })),
    buildActionEventPayload: vi.fn(() => ({})),
    validateActionEventPayload: vi.fn(),
    insertActionEvent: vi.fn(async () => ({ event_id: 'evt_1' })),
    mirrorActionEventToSourceInstance: vi.fn(() => undefined),
  };
});
vi.mock('@dpg/database', async () => {
  const actual = await vi.importActual<typeof import('@dpg/database')>('@dpg/database');
  return { ...actual, ensureActionPartition: vi.fn(async () => undefined), ensureActionEventPartition: vi.fn(async () => undefined) };
});
vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: vi.fn(async () => 1) }));
vi.mock('@api/db/postgres/drizzle_config', () => {
  const dbMock: Record<string, unknown> = {
    execute: vi.fn(async () => undefined),
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        // Pair-cap recount awaits `where`; the stored-action lookup calls `limit`.
        where: vi.fn(() =>
          Object.assign(Promise.resolve([{ open: 0 }]), { limit: vi.fn(async () => state.lookups.shift() ?? state.stored) }),
        ),
      })),
    })),
    insert: vi.fn((table: unknown) => {
      insertedTables.push(table);
      return {
        values: vi.fn((values: Record<string, unknown>) => {
          insertedValues.push(values);
          const returning = vi.fn(async () => {
            if (state.insertError) throw state.insertError;
            return [{
              action_id: values.action_id ?? 'generated-id',
              action_type: 'apply',
              action_status: 'created',
              update_count: 0,
              source_item_id: SOURCE_ID,
              target_item_id: TARGET_ID,
            }];
          });
          return Object.assign(Promise.resolve(undefined), { returning });
        }),
      };
    }),
    update: vi.fn(() => ({ set: () => ({ where: vi.fn(async () => undefined) }) })),
  };
  dbMock.transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(dbMock));
  return { db: dbMock };
});
vi.mock('@dpg/schemas', async () => {
  const actual = await vi.importActual<typeof import('@dpg/schemas')>('@dpg/schemas');
  return {
    ...actual,
    getActionInteraction: vi.fn(() => ({ requirement_schema: {}, event_schema: {}, reveals_pii_on_status: ['accepted'] })),
    validateAgainstJsonSchema: vi.fn(),
  };
});

import { perform_network_action } from '../perform_action.js';
import { consent_record } from '@api/db/postgres/schema';
import { getActionInteraction } from '@dpg/schemas';

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const ACTION_ID = '33333333-3333-4333-8333-333333333333';

const BODY = {
  action_id: ACTION_ID,
  action_type: 'apply',
  source_item: {
    item_network: 'exchange-a.local',
    item_domain: 'seeker',
    item_type: 'profile_1.0',
    item_id: SOURCE_ID,
    item_instance_url: 'http://a.local',
  },
  target_item: {
    item_network: 'blue_dot',
    item_domain: 'provider',
    item_type: 'job_posting_1.0',
    item_id: TARGET_ID,
    item_instance_url: BASE_URL,
  },
  source_item_owner: 'user-ref-of-a',
  requirements_snapshot: {},
  consent: { acknowledged: true, version: 1 },
  exchange_gate: { channel: 'self', age: 'adult', guardian: 'not_required' },
};

const storedRow = (overrides: Record<string, unknown> = {}) => ({
  action_id: ACTION_ID,
  action_type: 'apply',
  action_status: 'accepted',
  update_count: 2,
  source_item_network: 'exchange-a.local',
  source_item_id: SOURCE_ID,
  target_item_id: TARGET_ID,
  ...overrides,
});

const buildApp = (): FastifyInstance => {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.register(perform_network_action);
  return app;
};
const post = (payload: Record<string, unknown>) => buildApp().inject({ method: 'POST', url: '/action/perform', payload });

describe('POST /api/v1/network/action/perform — from the Exchange Adapter', () => {
  beforeEach(() => {
    state.stored = [];
    state.lookups = [];
    state.gatedDomains = [];
    state.insertError = undefined;
    adapterCaller.mockReset().mockResolvedValue(true);
    actionsOn.mockReset().mockReturnValue(true);
    vi.mocked(getActionInteraction).mockClear();
    insertedTables.length = 0;
    insertedValues.length = 0;
  });

  it('creates the action under the given action_id and writes no consent row', async () => {
    const res = await post(BODY);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ action_id: ACTION_ID, action_status: 'created' });
    expect(insertedValues[0]).toMatchObject({ action_id: ACTION_ID, source_item_owner: 'user-ref-of-a' });
    expect(insertedTables).not.toContain(consent_record);
  });

  it("looks up this network's own interaction for the sending exchange's id", async () => {
    await post(BODY);
    expect(vi.mocked(getActionInteraction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fromNetwork: 'exchange-a.local' }),
      { foreignNetworksAsLocal: true },
    );
  });

  it('keeps the exact interaction lookup for a signals-dpg peer', async () => {
    adapterCaller.mockResolvedValue(false);
    const { action_id: _id, exchange_gate: _gate, ...peerBody } = BODY;
    await post(peerBody);
    expect(vi.mocked(getActionInteraction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { foreignNetworksAsLocal: false },
    );
  });

  it("never reads the sending exchange's item from this instance, even at the same URL", async () => {
    const { fetchLocalItemSnapshot } = await import('@/utils/action_event_runtime');
    vi.mocked(fetchLocalItemSnapshot).mockClear();
    const res = await post({ ...BODY, source_item: { ...BODY.source_item, item_instance_url: BASE_URL } });
    expect(res.statusCode).toBe(201);
    expect(vi.mocked(fetchLocalItemSnapshot)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchLocalItemSnapshot).mock.calls[0]?.[1]).toMatchObject({ item_id: TARGET_ID });
  });

  it('refuses an action from the Adapter while EXCHANGE_ACTIONS_ENABLED is off', async () => {
    actionsOn.mockReturnValue(false);
    const res = await post(BODY);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'EXCHANGE_ACTIONS_DISABLED' });
    expect(insertedValues).toHaveLength(0);
  });

  it('refuses action_id and exchange_gate from a signals-dpg peer', async () => {
    adapterCaller.mockResolvedValue(false);
    const res = await post(BODY);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('INVALID_ACTION_REQUEST');
    expect(insertedValues).toHaveLength(0);
  });

  it('still writes the consent row for a signals-dpg peer', async () => {
    adapterCaller.mockResolvedValue(false);
    const { action_id: _id, exchange_gate: _gate, ...peerBody } = BODY;
    const res = await post(peerBody);
    expect(res.statusCode).toBe(201);
    expect(insertedTables).toContain(consent_record);
  });

  it('answers a repeat with the stored action and creates nothing', async () => {
    state.stored = [storedRow()];
    const res = await post(BODY);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      action_id: ACTION_ID,
      action_type: 'apply',
      action_status: 'accepted',
      update_count: 2,
      source_item_id: SOURCE_ID,
      target_item_id: TARGET_ID,
    });
    expect(insertedValues).toHaveLength(0);
  });

  it('refuses an action_id that belongs to another action', async () => {
    state.stored = [storedRow({ source_item_network: 'exchange-c.local' })];
    const res = await post(BODY);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('ACTION_ID_CONFLICT');
  });

  it('answers a concurrent duplicate insert with the stored action', async () => {
    state.insertError = Object.assign(new Error('insert failed'), { cause: { code: '23505' } });
    state.lookups = [[], [storedRow({ action_status: 'created', update_count: 0 })]];
    const res = await post(BODY);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ action_id: ACTION_ID, action_status: 'created' });
  });

  describe('channel rule re-checked when the source domain is age-gated', () => {
    beforeEach(() => {
      state.gatedDomains = ['seeker'];
    });

    it.each([
      ['external, minor', { channel: 'external', age: 'minor', guardian: 'not_required' }],
      ['external, age unknown', { channel: 'external', age: 'unknown', guardian: 'not_required' }],
      ['self, minor without guardian', { channel: 'self', age: 'minor', guardian: 'not_required' }],
    ])('refuses %s', async (_label, gate) => {
      const res = await post({ ...BODY, exchange_gate: gate });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('MINOR_ACTION_CHANNEL_BLOCKED');
      expect(insertedValues).toHaveLength(0);
    });

    it('refuses a request with no channel statement', async () => {
      const { exchange_gate: _gate, ...noGate } = BODY;
      const res = await post(noGate);
      expect(res.statusCode).toBe(403);
    });

    it.each([
      ['an adult on the external channel', { channel: 'external', age: 'adult', guardian: 'not_required' }],
      ['a minor with a verified guardian', { channel: 'self', age: 'minor', guardian: 'verified' }],
    ])('allows %s', async (_label, gate) => {
      const res = await post({ ...BODY, exchange_gate: gate });
      expect(res.statusCode).toBe(201);
    });
  });

  it('allows any channel statement when the source domain is not age-gated', async () => {
    const res = await post({ ...BODY, exchange_gate: { channel: 'external', age: 'minor', guardian: 'not_required' } });
    expect(res.statusCode).toBe(201);
  });
});

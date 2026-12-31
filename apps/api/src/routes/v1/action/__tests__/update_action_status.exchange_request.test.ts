import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

/**
 * update-status on the exchange that holds a request from another exchange
 * (R2.4 P4, R2.5 E1, E3): every response needs the exchange_accept consent,
 * written in the status transaction; with the Adapter's token the entry carries
 * the block for the requesting exchange (contact only on a reveal status); no
 * email goes to the requesting user; the Adapter cancels the request or adds
 * the requesting exchange's contact. Local actions keep their rules.
 */

const ACTION_ID = '00000000-0000-4000-8000-000000000bbb';

const { m, state } = vi.hoisted(() => ({
  m: {
    adapter: vi.fn(async () => false),
    version: vi.fn<(input: { stage: string }) => Promise<number | null>>(),
    notify: vi.fn(async () => undefined),
    itemContact: vi.fn(),
    attach: vi.fn(async () => true),
    inserts: [] as Array<Record<string, unknown>>,
    transactions: vi.fn(),
  },
  state: { row: {} as Record<string, unknown> },
}));

vi.mock('@/services/actions/exchange_lookup', () => ({
  exchangeActionsOn: () => true,
  storedActionLookup: () => ({ foreignNetworksAsLocal: true }),
}));
vi.mock('@/services/actions/exchange_copy', () => ({
  isExchangeCopyRow: vi.fn(async () => false),
  EXCHANGE_FAILED_STATUS: 'failed',
}));
vi.mock('@/services/actions/exchange_peer', () => ({ copyRowInteraction: vi.fn() }));
vi.mock('@/services/actions/exchange_contact', () => ({
  itemContact: m.itemContact,
  attachContactToEvent: m.attach,
  sealContact: vi.fn(),
}));
vi.mock('@/utils/exchange_adapter_caller', () => ({ isExchangeAdapterCaller: m.adapter }));
vi.mock('@/notifications/notify_actions', () => ({ dispatchActionNotifications: m.notify }));
vi.mock('@/services/consent_version', () => ({ resolveConsentVersion: m.version }));
vi.mock('@/config', () => ({
  apiConfig: { bulk_max_items: 100 },
  getCurrentApiBaseUrl: () => 'http://b.local',
  databasesConfig: { pg_url: 'postgres://test/test', redis_url: 'redis://test' },
}));
vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: vi.fn(async () => {}),
  auth_middleware: vi.fn(async () => {}),
}));
vi.mock('@/services/guardian_action_gate', () => ({
  guardianActionGate: vi.fn(async () => ({ status: 'not_required' })),
  guardianBulkActionGate: vi.fn(async () => new Map()),
  guardianGateFailure: vi.fn(() => null),
}));
vi.mock('@api/db/postgres/drizzle_config', () => {
  const dbMock: Record<string, unknown> = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [state.row]) })) })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn(() => ({ returning: vi.fn(async () => [{ ...state.row, ...values }]) })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(async (values: Record<string, unknown>) => {
        m.inserts.push(values);
      }),
    })),
  };
  dbMock.transaction = vi.fn(async (cb: (tx: unknown) => unknown) => {
    m.transactions();
    return cb(dbMock);
  });
  return { db: dbMock };
});
vi.mock('@dpg/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/database')>()),
  ensureActionEventPartition: vi.fn(async () => undefined),
}));
vi.mock('@/utils/action_event_runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/action_event_runtime')>()),
  buildActionEventPayload: vi.fn(() => ({})),
  validateActionEventPayload: vi.fn(),
  insertActionEvent: vi.fn(async () => ({ event_id: 'evt' })),
  mirrorActionEventToSourceInstance: vi.fn(() => undefined),
  fetchLocalItemSnapshot: vi.fn(async () => ({
    created_by: 'usr_b',
    item_locations: [],
    private_state: {},
    lifecycle_status: 'live',
  })),
}));
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => ({ id: 'blue_dot', actions: {}, domains: [] })),
}));
vi.mock('@dpg/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/schemas')>()),
  getActionInteraction: vi.fn(() => ({
    event_schema: {},
    reveals_pii_on_status: ['accepted'],
    metric_categories: { cancel: ['cancelled'] },
  })),
}));

import { update_action_status } from '../update_action_status.js';

const REQUEST_ROW = {
  action_id: ACTION_ID,
  action_type: 'apply',
  partition_network: 'blue_dot',
  action_status: 'created',
  update_count: 0,
  remarks: null,
  source_item_network: 'exchange-a.local',
  source_item_domain: 'seeker',
  source_item_type: 'profile_1.0',
  source_item_id: '11111111-1111-4111-8111-111111111111',
  source_item_instance_url: 'http://a.remote',
  source_item_owner: 'ref_abc',
  target_item_network: 'blue_dot',
  target_item_domain: 'provider',
  target_item_type: 'job_1.0',
  target_item_id: '22222222-2222-4222-8222-222222222222',
  target_item_instance_url: 'http://b.local',
  target_item_owner: 'usr_b',
  requirements_snapshot: {},
};
const LOCAL_ROW = {
  ...REQUEST_ROW,
  source_item_network: 'blue_dot',
  source_item_instance_url: 'http://b.local',
  source_item_owner: 'usr_seeker',
};
const CONSENT = { acknowledged: true as const, version: 9, brand: null };
const ASHA = { name: 'Asha', email: 'asha@example.org' };

const buildApp = (user: { id: string }): FastifyInstance => {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: typeof user }).user = user;
  });
  app.register(update_action_status);
  return app;
};
const update = async (entry: Record<string, unknown>, user = 'usr_b') => {
  const res = await buildApp({ id: user }).inject({ method: 'POST', url: '/update-status', payload: [entry] });
  return res.json().results[0] as Record<string, unknown>;
};
const consentRows = () => m.inserts.filter((row) => row.consentCategory === 'action');

beforeEach(() => {
  state.row = { ...REQUEST_ROW };
  m.inserts.length = 0;
  m.transactions.mockClear();
  m.notify.mockClear();
  m.adapter.mockReset().mockResolvedValue(false);
  m.version.mockReset().mockImplementation(async ({ stage }) => (stage === 'exchange_accept' ? 3 : 1));
  m.itemContact.mockReset().mockResolvedValue(ASHA);
  m.attach.mockReset().mockResolvedValue(true);
});

describe('the record owner responds to a request from another exchange (P4)', () => {
  it.each(['accepted', 'rejected'])('refuses a response (%s) without the consent: CONSENT_REQUIRED, nothing changed', async (action_status) => {
    expect(await update({ action_id: ACTION_ID, action_status })).toMatchObject({
      status: 'error',
      error: 'CONSENT_REQUIRED',
    });
    expect(m.transactions).not.toHaveBeenCalled();
    expect(m.inserts).toHaveLength(0);
  });

  it('records exchange_accept, with the requesting exchange, in the status transaction — on a reject too', async () => {
    const entry = await update({ action_id: ACTION_ID, action_status: 'rejected', consent: CONSENT });
    expect(entry).toMatchObject({ status: 'success', action_status: 'rejected', update_count: 1 });
    expect(m.transactions).toHaveBeenCalledTimes(1);
    expect(consentRows()).toEqual([
      expect.objectContaining({
        actionStage: 'exchange_accept',
        actionType: 'apply',
        userId: 'usr_b',
        actionId: ACTION_ID,
        itemId: REQUEST_ROW.target_item_id,
        network: 'blue_dot',
        documentVersion: 3,
        metadata: { exchange: 'exchange-a.local' },
      }),
    ]);
  });

  it('writes exchange_accept instead of accept on a reveal status, resolving the version on the server', async () => {
    await update({ action_id: ACTION_ID, action_status: 'accepted', consent: CONSENT });
    expect(consentRows().map((row) => row.actionStage)).toEqual(['exchange_accept']);
    expect(m.version).toHaveBeenCalledWith(expect.objectContaining({ stage: 'exchange_accept', actionType: 'apply' }));
    expect(m.version).not.toHaveBeenCalledWith(expect.objectContaining({ stage: 'accept' }));
  });

  it('refuses CONSENT_VERSION_UNCONFIGURED when the action type has no exchange_accept statement, changing nothing', async () => {
    m.version.mockResolvedValue(null);
    expect(await update({ action_id: ACTION_ID, action_status: 'rejected', consent: CONSENT })).toMatchObject({
      status: 'error',
      error: 'CONSENT_VERSION_UNCONFIGURED',
    });
    expect(m.transactions).not.toHaveBeenCalled();
  });

  it('keeps local actions as they were: a reveal writes accept, a non-reveal response needs no consent', async () => {
    state.row = { ...LOCAL_ROW };
    expect(await update({ action_id: ACTION_ID, action_status: 'rejected' })).toMatchObject({ status: 'success' });
    expect(consentRows()).toHaveLength(0);

    expect(await update({ action_id: ACTION_ID, action_status: 'accepted' })).toMatchObject({ error: 'CONSENT_REQUIRED' });
    await update({ action_id: ACTION_ID, action_status: 'accepted', consent: CONSENT });
    expect(consentRows().map((row) => row.actionStage)).toEqual(['accept']);
    expect(consentRows()[0]).not.toHaveProperty('metadata');
  });
});

describe('the answer for the Adapter (E1, C114)', () => {
  it('without the Adapter token carries no exchange block', async () => {
    const entry = await update({ action_id: ACTION_ID, action_status: 'accepted', consent: CONSENT });
    expect(entry).not.toHaveProperty('exchange');
    expect(m.itemContact).not.toHaveBeenCalled();
  });

  it('with the token carries the status block, with the owner\'s contact on a reveal status', async () => {
    m.adapter.mockResolvedValue(true);
    const entry = await update({ action_id: ACTION_ID, action_status: 'accepted', consent: CONSENT });
    expect(entry.exchange).toEqual({
      peer: 'exchange-a.local',
      kind: 'status',
      action_id: ACTION_ID,
      action_status: 'accepted',
      update_count: 1,
      contact: ASHA,
    });
    expect(m.itemContact).toHaveBeenCalledWith(
      expect.objectContaining({ item_id: REQUEST_ROW.target_item_id, item_network: 'blue_dot' }),
      expect.anything(),
    );
  });

  it('with the token carries no contact on a status that does not reveal', async () => {
    m.adapter.mockResolvedValue(true);
    const entry = await update({ action_id: ACTION_ID, action_status: 'rejected', consent: CONSENT });
    expect(entry.exchange).toEqual({
      peer: 'exchange-a.local',
      kind: 'status',
      action_id: ACTION_ID,
      action_status: 'rejected',
      update_count: 1,
    });
    expect(m.itemContact).not.toHaveBeenCalled();
  });

  it('sends no email to the requesting user, a reference rather than a user of this exchange', async () => {
    await update({ action_id: ACTION_ID, action_status: 'accepted', consent: CONSENT });
    expect(m.notify).toHaveBeenCalledTimes(1);
    expect(m.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ ownerUserId: null }),
        target: expect.objectContaining({ ownerUserId: 'usr_b' }),
      }),
      expect.anything(),
    );
  });

  it('still emails the source of a local action', async () => {
    state.row = { ...LOCAL_ROW };
    await update({ action_id: ACTION_ID, action_status: 'rejected' });
    expect(m.notify).toHaveBeenCalledWith(
      expect.objectContaining({ source: expect.objectContaining({ ownerUserId: 'usr_seeker' }) }),
      expect.anything(),
    );
  });
});

describe('the Adapter cancels a request, or adds the requesting exchange\'s contact (C102 additions)', () => {
  const asAdapter = { id: 'usr_adapter' };
  const cancel = (peer = 'exchange-a.local') =>
    update({ action_id: ACTION_ID, action_status: 'cancelled', exchange: { peer } }, asAdapter.id);

  beforeEach(() => m.adapter.mockResolvedValue(true));

  it('cancels while nothing has been answered, with no consent and no email', async () => {
    const entry = await cancel();
    expect(entry).toMatchObject({ status: 'success', action_status: 'cancelled', update_count: 1 });
    expect(consentRows()).toHaveLength(0);
    expect(m.notify).not.toHaveBeenCalled();
    expect(entry).not.toHaveProperty('exchange');
  });

  it('refuses a cancel after the owner answered: RECEIVER_ALREADY_ACTED, row unchanged', async () => {
    state.row = { ...REQUEST_ROW, action_status: 'accepted', update_count: 1 };
    expect(await cancel()).toMatchObject({ status: 'error', error: 'RECEIVER_ALREADY_ACTED' });
    expect(m.transactions).not.toHaveBeenCalled();
  });

  it.each([
    ['another exchange', async () => cancel('exchange-c.local')],
    ['a caller that is not the Adapter', async () => {
      m.adapter.mockResolvedValue(false);
      return cancel();
    }],
    ['a local action', async () => {
      state.row = { ...LOCAL_ROW };
      return cancel();
    }],
  ])('refuses a cancel for %s with NOT_EXCHANGE_ROW', async (_label, run) => {
    expect(await run()).toMatchObject({ status: 'error', error: 'NOT_EXCHANGE_ROW' });
    expect(m.transactions).not.toHaveBeenCalled();
  });

  it('refuses a status that is neither a cancel nor a contact', async () => {
    const entry = await update(
      { action_id: ACTION_ID, action_status: 'accepted', exchange: { peer: 'exchange-a.local' } },
      asAdapter.id,
    );
    expect(entry).toMatchObject({ status: 'error', error: 'INVALID_ACTION_EVENT' });
  });

  it('does not let the record owner cancel a request from another exchange', async () => {
    m.adapter.mockResolvedValue(false);
    expect(await update({ action_id: ACTION_ID, action_status: 'cancelled' })).toMatchObject({
      error: 'NOT_SOURCE_ITEM_OWNER',
    });
  });

  describe('contact (update)', () => {
    beforeEach(() => {
      state.row = { ...REQUEST_ROW, action_status: 'accepted', update_count: 1 };
    });
    const sendContact = (extra: Record<string, unknown> = {}) =>
      update(
        {
          action_id: ACTION_ID,
          action_status: 'accepted',
          exchange: { peer: 'exchange-a.local', contact: ASHA, ...extra },
        },
        asAdapter.id,
      );

    it('stores it once the request\'s status reveals, leaving status and update count', async () => {
      expect(await sendContact()).toMatchObject({ status: 'success', action_status: 'accepted', update_count: 1 });
      expect(m.attach).toHaveBeenCalledWith(state.row, 'http://b.local', ASHA);
      expect(m.transactions).not.toHaveBeenCalled();
      expect(m.notify).not.toHaveBeenCalled();
    });

    it('refuses CONTACT_NOT_REVEALED while the request is not at a reveal status', async () => {
      state.row = { ...REQUEST_ROW, action_status: 'rejected', update_count: 1 };
      expect(await update(
        { action_id: ACTION_ID, action_status: 'rejected', exchange: { peer: 'exchange-a.local', contact: ASHA } },
        asAdapter.id,
      )).toMatchObject({ status: 'error', error: 'CONTACT_NOT_REVEALED' });
      expect(m.attach).not.toHaveBeenCalled();
    });

    it('refuses a contact for another exchange\'s request with NOT_EXCHANGE_ROW', async () => {
      expect(await sendContact({ peer: 'exchange-c.local' })).toMatchObject({ error: 'NOT_EXCHANGE_ROW' });
      expect(m.attach).not.toHaveBeenCalled();
    });

    it('refuses an action_status that is not the request\'s current one', async () => {
      const entry = await update(
        { action_id: ACTION_ID, action_status: 'completed', exchange: { peer: 'exchange-a.local', contact: ASHA } },
        asAdapter.id,
      );
      expect(entry).toMatchObject({ status: 'error', error: 'INVALID_PAYLOAD' });
    });
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

/**
 * Copy rows (actions on another exchange's record) in update-status (R2.1 S5,
 * R2.5 E2, E3): only the Exchange Adapter applies the holding exchange's status
 * to its row; a user's cancel is returned to the Adapter as a prepared cancel,
 * and any other user change is refused EXCHANGE_ACTION_NOT_LOCAL. Applying the
 * status is exercised in exchange_status.test.ts and, against Postgres, in
 * exchange_copy.integration.test.ts.
 */

const { row, copy, peer, status, adapter } = vi.hoisted(() => ({
  row: {
    current: {
      partition_network: 'exchange-b.local',
      action_type: 'apply',
      action_id: '33333333-3333-4333-8333-333333333333',
      action_status: 'requested',
      update_count: 0,
      source_item_owner: 'usr_a',
      target_item_owner: 'system',
    } as Record<string, unknown>,
  },
  copy: { isRow: vi.fn(async () => true) },
  peer: { interaction: vi.fn() },
  status: {
    apply: vi.fn(async () => ({
      action_id: '33333333-3333-4333-8333-333333333333',
      action_type: 'apply',
      action_status: 'created',
      update_count: 0,
    })),
  },
  adapter: vi.fn(async () => true),
}));

vi.mock('@/services/actions/exchange_copy', () => ({
  isExchangeCopyRow: copy.isRow,
  EXCHANGE_FAILED_STATUS: 'failed',
}));
vi.mock('@/services/actions/exchange_peer', () => ({ copyRowInteraction: peer.interaction }));
vi.mock('@/services/actions/exchange_status', () => ({ applyPeerStatus: status.apply }));
vi.mock('@/utils/exchange_adapter_caller', () => ({ isExchangeAdapterCaller: adapter }));
vi.mock('@/config', () => ({
  apiConfig: { bulk_max_items: 100 },
  getCurrentApiBaseUrl: () => 'http://a.local',
  // Imported modules build clients at load time; nothing here connects.
  databasesConfig: { pg_url: 'postgres://test/test', redis_url: 'redis://test' },
}));
vi.mock('@/services/guardian_action_gate', () => ({
  guardianActionGate: vi.fn(),
  guardianBulkActionGate: vi.fn(async () => new Map()),
  guardianGateFailure: vi.fn(() => null),
}));
vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: vi.fn(async () => {}),
  auth_middleware: vi.fn(async () => {}),
}));
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(async () => [row.current]) })),
      })),
    })),
  },
}));
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => {
    throw new Error('copy rows must not reach the local interaction lookup');
  }),
}));

import { update_action_status } from '../update_action_status.js';

const ACTION_ID = '33333333-3333-4333-8333-333333333333';
const COPY_ROW = {
  partition_network: 'exchange-b.local',
  action_type: 'apply',
  action_id: ACTION_ID,
  action_status: 'requested',
  update_count: 0,
  source_item_owner: 'usr_a',
  target_item_owner: 'system',
};

const buildApp = (user = { id: 'usr_adapter' }): FastifyInstance => {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: typeof user }).user = user;
  });
  app.register(update_action_status);
  return app;
};
const update = (entry: Record<string, unknown>, user?: { id: string }) =>
  buildApp(user).inject({ method: 'POST', url: '/update-status', payload: [entry] });

describe('update-status on a copy row, Adapter path (C102)', () => {
  beforeEach(() => {
    row.current = { ...COPY_ROW };
    copy.isRow.mockReset().mockResolvedValue(true);
    status.apply.mockClear();
    adapter.mockReset().mockResolvedValue(true);
  });

  it('hands the holding exchange\'s status, update count and contact to the copy-row apply', async () => {
    const contact = { name: 'Asha', email: 'asha@example.org' };
    const res = await update({
      action_id: ACTION_ID,
      action_status: 'accepted',
      exchange: { peer: 'exchange-b.local', update_count: 1, contact },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0]).toMatchObject({ status: 'success', action_status: 'created' });
    expect(status.apply).toHaveBeenCalledWith(
      row.current,
      'exchange-b.local',
      { status: 'accepted', updateCount: 1, errorCode: undefined, remarks: undefined, contact },
      expect.anything(),
    );
  });

  it('passes a refusal through with its code', async () => {
    await update({
      action_id: ACTION_ID,
      action_status: 'failed',
      remarks: 'not live',
      exchange: { peer: 'exchange-b.local', update_count: 0, error_code: 'ITEM_NOT_AVAILABLE' },
    });
    expect(status.apply).toHaveBeenCalledWith(
      row.current,
      'exchange-b.local',
      expect.objectContaining({ errorCode: 'ITEM_NOT_AVAILABLE', remarks: 'not live' }),
      expect.anything(),
    );
  });

  it('refuses a status with no update_count', async () => {
    const res = await update({ action_id: ACTION_ID, action_status: 'accepted', exchange: { peer: 'exchange-b.local' } });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'INVALID_PAYLOAD' });
    expect(status.apply).not.toHaveBeenCalled();
  });

  it.each([
    ['from anyone but the Adapter', async () => adapter.mockResolvedValue(false), 'exchange-b.local'],
    ['for another exchange', async () => undefined, 'exchange-c.local'],
    ['on a local row', async () => copy.isRow.mockResolvedValue(false), 'exchange-b.local'],
  ])('refuses an answer %s with NOT_EXCHANGE_ROW', async (_label, arrange, peerId) => {
    await arrange();
    const res = await update({ action_id: ACTION_ID, action_status: 'created', exchange: { peer: peerId, update_count: 0 } });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'NOT_EXCHANGE_ROW' });
    expect(status.apply).not.toHaveBeenCalled();
  });
});

describe('update-status on a copy row, the user\'s cancel (C114, R25-3)', () => {
  beforeEach(() => {
    row.current = { ...COPY_ROW, action_status: 'created' };
    copy.isRow.mockReset().mockResolvedValue(true);
    status.apply.mockClear();
    adapter.mockReset().mockResolvedValue(true);
    peer.interaction.mockReset().mockResolvedValue({ metric_categories: { cancel: ['cancelled'] } });
  });

  it('returns the prepared cancel with the row unchanged', async () => {
    const res = await update({ action_id: ACTION_ID, action_status: 'cancelled' }, { id: 'usr_a' });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0]).toEqual({
      index: 0,
      status: 'success',
      action_id: ACTION_ID,
      action_type: 'apply',
      action_status: 'created',
      update_count: 0,
      exchange: { peer: 'exchange-b.local', kind: 'cancel', action_id: ACTION_ID, action_status: 'cancelled' },
    });
    expect(status.apply).not.toHaveBeenCalled();
  });

  it('refuses a cancel not through the Adapter with EXCHANGE_ACTION_NOT_LOCAL', async () => {
    adapter.mockResolvedValue(false);
    const res = await update({ action_id: ACTION_ID, action_status: 'cancelled' }, { id: 'usr_a' });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'EXCHANGE_ACTION_NOT_LOCAL' });
    expect(peer.interaction).not.toHaveBeenCalled();
  });

  it('refuses any other status change by the user, Adapter or not', async () => {
    const res = await update({ action_id: ACTION_ID, action_status: 'accepted' }, { id: 'usr_a' });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'EXCHANGE_ACTION_NOT_LOCAL' });
  });

  it('refuses a cancel by someone who is not the source owner', async () => {
    const res = await update({ action_id: ACTION_ID, action_status: 'cancelled' }, { id: 'usr_other' });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'NOT_SOURCE_ITEM_OWNER' });
  });

  it('refuses a cancel once the holding exchange has answered with RECEIVER_ALREADY_ACTED', async () => {
    row.current = { ...COPY_ROW, action_status: 'accepted', update_count: 1 };
    const res = await update({ action_id: ACTION_ID, action_status: 'cancelled' }, { id: 'usr_a' });
    expect(res.json().results[0]).toMatchObject({ status: 'error', error: 'RECEIVER_ALREADY_ACTED' });
  });

  it('refuses a cancel of a cancelled request, and of a failed one', async () => {
    row.current = { ...COPY_ROW, action_status: 'cancelled' };
    expect((await update({ action_id: ACTION_ID, action_status: 'cancelled' }, { id: 'usr_a' })).json().results[0])
      .toMatchObject({ error: 'ACTION_CANCELLED' });
    row.current = { ...COPY_ROW, action_status: 'failed' };
    expect((await update({ action_id: ACTION_ID, action_status: 'cancelled' }, { id: 'usr_a' })).json().results[0])
      .toMatchObject({ error: 'EXCHANGE_ACTION_NOT_LOCAL' });
  });
});

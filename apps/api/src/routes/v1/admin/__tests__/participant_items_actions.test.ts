import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { PARTICIPANT_ACTIONS_MAX } from '@dpg/schemas';

const { execute, configState } = vi.hoisted(() => ({
  execute: vi.fn(),
  configState: { served_domains: [] as { network: string; domain: string }[] },
}));

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: { execute } }));
vi.mock('@/config', () => ({ apiConfig: configState }));
vi.mock('@/services/authz/profile_reach', () => ({ coordinatorScope: vi.fn(), reachedProfiles: vi.fn() }));
vi.mock('@/utils/item_decrypt', () => ({ decryptItemPrivate: vi.fn() }));
vi.mock('@/services/minor_profile', () => ({ notMinorProfile: vi.fn() }));

import { readActionsForItems } from '../_participant_items';

const dialect = new PgDialect();
const renderedQuery = () => dialect.sqlToQuery(execute.mock.calls[0][0] as SQL);

function row(overrides: Record<string, unknown> = {}) {
  return {
    item_id: 'i1',
    direction: 'received',
    action_id: 'a1',
    action_type: 'connect',
    action_status: 'created',
    counterparty_network: 'blue_dot',
    counterparty_domain: 'provider',
    counterparty_type: 'profile_1.0',
    counterparty_id: 'p1',
    counterparty_instance_url: 'http://provider.local',
    remarks: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: new Date('2026-01-02T00:00:00.000Z'),
    ...overrides,
  };
}

beforeEach(() => {
  execute.mockReset();
  configState.served_domains = [{ network: 'blue_dot', domain: 'seeker' }];
});

describe('readActionsForItems', () => {
  it('runs no query for an empty id list', async () => {
    const result = await readActionsForItems([]);

    expect(result.size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('groups rows by item and maps each to the snapshot shape', async () => {
    execute.mockResolvedValueOnce({
      rows: [
        row(),
        row({ item_id: 'i2', direction: 'sent', action_id: 'a2', remarks: 'note' }),
      ],
    });

    const result = await readActionsForItems(['i1', 'i2']);

    expect(result.get('i1')).toEqual({
      truncated: false,
      actions: [
        {
          action_id: 'a1',
          action_type: 'connect',
          action_status: 'created',
          direction: 'received',
          counterparty_item: {
            item_network: 'blue_dot',
            item_domain: 'provider',
            item_type: 'profile_1.0',
            item_id: 'p1',
            item_instance_url: 'http://provider.local',
          },
          remarks: null,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-02T00:00:00.000Z',
        },
      ],
    });
    expect(result.get('i2')?.actions[0]).toMatchObject({ action_id: 'a2', direction: 'sent', remarks: 'note' });
  });

  it('keeps at most the cap per item and flags the item as truncated', async () => {
    const rows = Array.from({ length: PARTICIPANT_ACTIONS_MAX + 1 }, (_, i) => row({ action_id: `a${i}` }));
    execute.mockResolvedValueOnce({ rows });

    const result = await readActionsForItems(['i1']);

    expect(result.get('i1')?.actions).toHaveLength(PARTICIPANT_ACTIONS_MAX);
    expect(result.get('i1')?.truncated).toBe(true);
  });

  it('limits both sides to the served networks', async () => {
    execute.mockResolvedValueOnce({ rows: [] });

    await readActionsForItems(['i1']);

    const q = renderedQuery();
    expect(q.sql.match(/"partition_network" in/g)).toHaveLength(2);
    expect(q.params).toContain('blue_dot');
  });

  it('drops the network filter when no domains are served', async () => {
    configState.served_domains = [];
    execute.mockResolvedValueOnce({ rows: [] });

    await readActionsForItems(['i1']);

    expect(renderedQuery().sql).not.toContain('"partition_network"');
  });
});

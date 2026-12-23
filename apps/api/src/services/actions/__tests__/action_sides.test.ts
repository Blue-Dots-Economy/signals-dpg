import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rows, wheres } = vi.hoisted(() => ({ rows: [] as unknown[][], wheres: [] as unknown[] }));

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async (w: unknown) => {
          wheres.push(w);
          return rows.shift() ?? [];
        },
      }),
    }),
  },
}));

const { readActionSides } = await import('../action_sides.js');

const A1 = '018f0000-0000-7000-8000-000000000001';
const A2 = '018f0000-0000-7000-8000-000000000002';

beforeEach(() => {
  rows.length = 0;
  wheres.length = 0;
});

describe('readActionSides', () => {
  it('returns nothing and does not query when no id is a uuid', async () => {
    expect(await readActionSides([])).toEqual([]);
    expect(await readActionSides(['act-1', 'nope'])).toEqual([]);
    expect(wheres).toHaveLength(0);
  });

  it('maps each row to its type and both sides, skipping ids that are not uuids', async () => {
    rows.push([
      {
        action_id: A1,
        action_type: 'apply',
        source_item_id: 'item-s',
        source_item_network: 'blue_dot',
        source_item_owner: 'acct-1',
        target_item_id: 'item-t',
        target_item_network: 'blue_dot',
        target_item_owner: null,
      },
    ]);
    expect(await readActionSides([A1, 'bad', A2])).toEqual([
      {
        action_id: A1,
        action_type: 'apply',
        source: { item_id: 'item-s', network: 'blue_dot', owner: 'acct-1' },
        target: { item_id: 'item-t', network: 'blue_dot', owner: null },
      },
    ]);
    expect(wheres).toHaveLength(1);
  });
});

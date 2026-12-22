import { describe, expect, it } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  actionCursorCondition,
  actionOrderBy,
  compareActionKeys,
  decodeActionCursor,
  encodeActionCursor,
  type ActionSortKey,
  updatedAtKey,
} from '../action_cursor';

const dialect = new PgDialect();
const render = (q: SQL) => dialect.sqlToQuery(q);

const T = '2026-12-01T10:00:00.123456Z';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

describe('action list cursor', () => {
  it('round-trips each sort', () => {
    expect(decodeActionCursor(encodeActionCursor('recent', { t: T, i: A }), 'recent')).toEqual({ t: T, i: A });
    expect(decodeActionCursor(encodeActionCursor('match_score', { t: T, i: A, k: 4.5 }), 'match_score')).toEqual({ t: T, i: A, k: 4.5 });
    expect(decodeActionCursor(encodeActionCursor('distance', { t: T, i: A, d: null }), 'distance')).toEqual({ t: T, i: A, d: null });
  });

  it.each([
    ['garbage', 'not-base64-json'],
    ['another sort', encodeActionCursor('oldest', { t: T, i: A })],
    ['no such date', Buffer.from(JSON.stringify({ s: 'recent', t: '2026-02-30T10:00:00.000000Z', i: A })).toString('base64url')],
    ['bad id', Buffer.from(JSON.stringify({ s: 'recent', t: T, i: 'x' })).toString('base64url')],
    ['extra key', Buffer.from(JSON.stringify({ s: 'recent', t: T, i: A, k: 1 })).toString('base64url')],
  ])('refuses %s', (_name, cursor) => {
    expect(decodeActionCursor(cursor, 'recent')).toBeNull();
  });

  it('breaks ties on the action id, and puts missing scores and distances last', () => {
    const a: ActionSortKey = { t: T, i: A, k: null, d: null };
    const b: ActionSortKey = { t: T, i: B, k: 3, d: 10 };
    expect(compareActionKeys('recent', a, b)).toBeGreaterThan(0);
    expect(compareActionKeys('oldest', a, b)).toBeLessThan(0);
    expect(compareActionKeys('match_score', a, b)).toBeGreaterThan(0);
    expect(compareActionKeys('distance', a, b)).toBeGreaterThan(0);
    expect(compareActionKeys('distance', { ...a, d: 10 }, b)).toBeGreaterThan(0);
  });

  it('orders oldest ascending, recent descending, and match_score by score first', () => {
    const text = (sort: 'recent' | 'oldest' | 'match_score') => actionOrderBy(sort).map((o) => render(o).sql);
    expect(text('oldest')).toEqual(['"item_actions"."updated_at" asc', '"item_actions"."action_id" asc']);
    expect(text('recent')).toEqual(['"item_actions"."updated_at" desc', '"item_actions"."action_id" desc']);
    expect(text('distance' as 'recent')).toEqual(text('recent'));
    const score = text('match_score');
    expect(score).toHaveLength(3);
    expect(score[0]).toContain(`coalesce("item_actions"."match_score", '-infinity'::real) desc`);
    expect(score.slice(1)).toEqual(text('recent'));
  });

  it('pages after the cursor in the direction of each sort', () => {
    const oldest = render(actionCursorCondition('oldest', { t: T, i: A }));
    expect(oldest.sql).toContain(') > (');
    expect(oldest.params).toEqual([T, A]);

    const recent = render(actionCursorCondition('recent', { t: T, i: A }));
    expect(recent.sql).toContain(') < (');
    expect(recent.params).toEqual([T, A]);

    const scored = render(actionCursorCondition('match_score', { t: T, i: A, k: 2.5 }));
    expect(scored.sql).toContain('coalesce("item_actions"."match_score"');
    expect(scored.params).toEqual([2.5, T, A]);

    const unscored = render(actionCursorCondition('match_score', { t: T, i: A, k: null }));
    expect(unscored.sql).toContain(`< ('-infinity'::real,`);
    expect(unscored.params).toEqual([T, A]);
  });

  it('reads updated_at to the microsecond in UTC', () => {
    expect(render(updatedAtKey()).sql).toBe(
      `to_char("item_actions"."updated_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    );
  });

  it('orders equal scores and distances by recency', () => {
    const a: ActionSortKey = { t: T, i: A, k: 3, d: 10 };
    const b: ActionSortKey = { t: T, i: B, k: 3, d: 10 };
    expect(compareActionKeys('match_score', a, b)).toBeGreaterThan(0);
    expect(compareActionKeys('distance', a, b)).toBeGreaterThan(0);
    expect(compareActionKeys('match_score', { ...a, k: 4 }, b)).toBeLessThan(0);
    expect(compareActionKeys('distance', { ...a, d: 5 }, b)).toBeLessThan(0);
  });
});

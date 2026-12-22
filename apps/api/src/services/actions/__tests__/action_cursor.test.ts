import { describe, expect, it } from 'vitest';
import {
  compareActionKeys,
  decodeActionCursor,
  encodeActionCursor,
  type ActionSortKey,
} from '../action_cursor';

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
});

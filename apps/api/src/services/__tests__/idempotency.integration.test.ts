import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { idempotency_key } from '@api/db/postgres/schema';
import {
  findStoredResponse,
  isIdempotencyConflict,
  readIdempotencyKey,
  saveResponse,
} from '@/services/idempotency';

const caller = 'test-idempotency-caller';
const scopeFor = (key: string, body: unknown = { n: 1 }) => {
  const r = readIdempotencyKey({ header: key, userId: caller, route: 'item.create', body });
  if (!r.ok || !r.scope) throw new Error('scope expected');
  return r.scope;
};

afterAll(async () => {
  await db.delete(idempotency_key).where(eq(idempotency_key.callerId, caller));
});

describe('idempotency store (integration)', () => {
  it('replays the stored response for the same key and body', async () => {
    const s = scopeFor('replay');
    expect(await findStoredResponse(db, s)).toEqual({ kind: 'none' });
    await db.transaction((tx) => saveResponse(tx, s, 201, { item_id: 'i1' }));
    expect(await findStoredResponse(db, s)).toEqual({ kind: 'replay', status: 201, body: { item_id: 'i1' } });
  });

  it('reports a mismatch for the same key with a different body', async () => {
    await db.transaction((tx) => saveResponse(tx, scopeFor('mismatch'), 201, {}));
    expect(await findStoredResponse(db, scopeFor('mismatch', { n: 2 }))).toEqual({ kind: 'mismatch' });
  });

  it('raises a conflict when two writes store the same key', async () => {
    const s = scopeFor('race');
    await db.transaction((tx) => saveResponse(tx, s, 201, {}));
    const err = await db.transaction((tx) => saveResponse(tx, s, 201, {})).catch((e: unknown) => e);
    expect(isIdempotencyConflict(err)).toBe(true);
  });

  it('ignores an expired key and deletes it on the next keyed write', async () => {
    const s = scopeFor('expired');
    const longAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await db.transaction((tx) => saveResponse(tx, s, 201, { old: true }, longAgo));
    expect(await findStoredResponse(db, s)).toEqual({ kind: 'none' });
    await db.transaction((tx) => saveResponse(tx, s, 201, { fresh: true }));
    expect(await findStoredResponse(db, s)).toEqual({ kind: 'replay', status: 201, body: { fresh: true } });
  });
});

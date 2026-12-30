import { describe, expect, it } from 'vitest';
import { isIdempotencyConflict, readIdempotencyKey, saveResponse } from '@/services/idempotency';

const base = { route: 'item.create', userId: 'u1', body: { b: 1, a: [2, 3] } };

describe('readIdempotencyKey', () => {
  it('returns no scope when the header is absent', () => {
    expect(readIdempotencyKey({ ...base, header: undefined })).toEqual({ ok: true, scope: null });
  });

  it('scopes the key to the caller, the acting org and the route', () => {
    const r = readIdempotencyKey({ ...base, header: 'k-1', actingOrgId: 'org9' });
    expect(r.ok && r.scope).toMatchObject({ callerId: 'u1|org9', route: 'item.create', key: 'k-1' });
  });

  it('keeps two coordinators of one org apart', () => {
    const r = readIdempotencyKey({ ...base, header: 'k-1', actingOrgId: 'org9', coordinatorId: 'c1' });
    expect(r.ok && r.scope?.callerId).toBe('u1|org9|c1');
  });

  it('hashes the body independently of key order', () => {
    const a = readIdempotencyKey({ ...base, header: 'k' });
    const b = readIdempotencyKey({ ...base, header: 'k', body: { a: [2, 3], b: 1 } });
    const c = readIdempotencyKey({ ...base, header: 'k', body: { a: [3, 2], b: 1 } });
    expect(a.ok && b.ok && a.scope?.requestHash === b.scope?.requestHash).toBe(true);
    expect(a.ok && c.ok && a.scope?.requestHash !== c.scope?.requestHash).toBe(true);
  });

  it.each([[''], ['x'.repeat(256)], ['has space'], ['naïve'], [['a', 'b']]])('rejects an invalid key %#', (header) => {
    expect(readIdempotencyKey({ ...base, header })).toEqual({ ok: false });
  });

  it('accepts a 255-character key', () => {
    expect(readIdempotencyKey({ ...base, header: 'x'.repeat(255) }).ok).toBe(true);
  });
});

describe('isIdempotencyConflict', () => {
  it('matches a unique violation on the idempotency key, directly or wrapped', () => {
    const pg = { code: '23505', constraint: 'idempotency_key_pkey' };
    expect(isIdempotencyConflict(pg)).toBe(true);
    expect(isIdempotencyConflict({ message: 'query failed', cause: pg })).toBe(true);
  });

  it('ignores other unique violations and other errors', () => {
    expect(isIdempotencyConflict({ code: '23505', constraint: 'items_pkey' })).toBe(false);
    expect(isIdempotencyConflict(new Error('x'))).toBe(false);
    expect(isIdempotencyConflict(null)).toBe(false);
  });
});

describe('saveResponse', () => {
  it('does nothing without a key', async () => {
    const tx = new Proxy({}, { get: () => { throw new Error('tx used'); } });
    await expect(saveResponse(tx as never, null, 201, {})).resolves.toBeUndefined();
  });
});

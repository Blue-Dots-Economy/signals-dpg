/**
 * The atomic fixed-window counter against a real Redis.
 *
 *   pnpm --filter api test:integration src/utils/__tests__/rate_window.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { redis } from '@api/db/secondary/redis';
import { incrWithinWindowAtomic } from '@/utils/rate_window';

const keys: string[] = [];
const key = () => {
  const k = `test:rate_window:${randomUUID()}`;
  keys.push(k);
  return k;
};

afterAll(async () => {
  if (keys.length > 0) await redis.del(...keys);
});

describe('incrWithinWindowAtomic (integration)', () => {
  it('sets the window on the first count, so the key always has a TTL', async () => {
    const k = key();
    expect(await incrWithinWindowAtomic(k, 60)).toBe(1);
    const ttl = await redis.ttl(k);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('keeps the first window on later counts', async () => {
    const k = key();
    await incrWithinWindowAtomic(k, 60);
    await redis.expire(k, 30);
    expect(await incrWithinWindowAtomic(k, 60)).toBe(2);
    expect(await redis.ttl(k)).toBeLessThanOrEqual(30);
  });

  it('gives a window to a counter left without one', async () => {
    const k = key();
    await redis.set(k, '2');
    expect(await incrWithinWindowAtomic(k, 60)).toBe(3);
    expect(await redis.ttl(k)).toBeGreaterThan(0);
  });
});

import { redis } from '@api/db/secondary/redis';

/**
 * Fixed-window counter: increments `key`, sets the window TTL on the first
 * hit, and returns the running count. The caller decides the limit.
 */
export async function incrWithinWindow(key: string, windowSec: number): Promise<number> {
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, windowSec);
  return count;
}

// INCR and the window in one script: a crash between two separate calls
// would leave a counter with no TTL that never resets. A key found without a
// TTL is given one.
const INCR_WITH_WINDOW = `local n = redis.call('INCR', KEYS[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return n`;

/** As `incrWithinWindow`, with the count and the window set atomically. */
export async function incrWithinWindowAtomic(key: string, windowSec: number): Promise<number> {
  return Number(await redis.eval(INCR_WITH_WINDOW, 1, key, windowSec));
}

/**
 * Gives back one hit of `key` — for a request that was counted up front but
 * turned out not to use what the limit protects (e.g. an export refused
 * before any data was read). Never takes the counter below zero.
 */
export async function refundWithinWindow(key: string): Promise<void> {
  const count = await redis.decr(key);
  if (count < 0) await redis.set(key, 0, 'KEEPTTL');
}

import { createHmac } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { authConfig } from '@/config';

/** Counters that limit a voice bot, in Redis. Each fails open: a Redis outage must not end live calls. */

export const RATE_WINDOW_SEC = 60;
export const NUMBERS_WINDOW_SEC = 3600;
/** Longest a counter may hold a call up when a connected Redis does not answer. */
const COUNTER_TIME_LIMIT_MS = 300;
/** Keys one address may have checked with Keycloak in a minute. A bot needs one every few minutes. */
const KEY_CHECKS_PER_MINUTE = 30;

/** Keyed with AUTH_SECRET: a plain hash of a phone number is reversible by trying every number. */
const phoneDigest = (phone: string) => createHmac('sha256', authConfig.secret).update(phone).digest('base64url');

/** Fails when `work` takes longer than the time limit. A later failure of `work` is ignored. */
async function withinTimeLimit<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${COUNTER_TIME_LIMIT_MS} ms`)), COUNTER_TIME_LIMIT_MS);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The shared client, once connected. While it is not, it queues every command
 * and sends them all on reconnect: calls that passed long ago would fill one
 * new window, and the next call would be refused.
 */
async function readyRedis() {
  const { redis } = await import('@api/db/secondary/redis');
  if (redis.status !== 'ready') throw new Error(`redis is not ready (${redis.status})`);
  return redis;
}

/** A Redis error also holds the command's arguments, the password among them. Never log it whole. */
const nameAndMessage = (err: unknown) =>
  err instanceof Error ? { name: err.name, message: err.message } : { name: 'unknown', message: '' };

/** Counts the request against the principal's minute. Fails open. */
export async function overVoiceRateLimit(principal: string, log: FastifyBaseLogger): Promise<boolean> {
  try {
    await readyRedis();
    const { incrWithinWindowAtomic } = await import('@/utils/rate_window');
    const count = await withinTimeLimit(incrWithinWindowAtomic(`voice:rl:${principal}`, RATE_WINDOW_SEC));
    return count > authConfig.voice_rate_limit_per_minute;
  } catch (err) {
    log.warn({ err: nameAndMessage(err), principal }, 'voice_rate_limit_unavailable');
    return false;
  }
}

/**
 * Adds the number (as an HMAC, never in clear) to the principal's hourly
 * HyperLogLog and, for each new number past
 * `VOICE_NUMBERS_ALERT_PER_HOUR`, warns with the count: one key calling for many numbers is a
 * leaked key or a bot looping. Fails open.
 */
export async function countVoiceNumber(principal: string, phone: string, log: FastifyBaseLogger): Promise<void> {
  try {
    await withinTimeLimit(addNumber(principal, phone, log));
  } catch (err) {
    log.warn({ err: nameAndMessage(err), principal }, 'voice_numbers_count_unavailable');
  }
}

async function addNumber(principal: string, phone: string, log: FastifyBaseLogger): Promise<void> {
  const redis = await readyRedis();
  const hour = Math.floor(Date.now() / (NUMBERS_WINDOW_SEC * 1000));
  const key = `voice:nums:${principal}:${hour}`;
  const added = await redis.pfadd(key, phoneDigest(phone));
  if (added !== 1) return; // a number already counted this hour: no new alert
  await redis.expire(key, NUMBERS_WINDOW_SEC * 2);
  const count = await redis.pfcount(key);
  if (count > authConfig.voice_numbers_alert_per_hour) {
    log.warn({ principal, count, metric: 'voice_numbers_per_hour' }, 'voice_many_numbers');
  }
}

/** Counts a key check against the address's minute. Fails open. */
export async function overKeyCheckLimit(ip: string, log: FastifyBaseLogger): Promise<boolean> {
  try {
    await readyRedis();
    const { incrWithinWindowAtomic } = await import('@/utils/rate_window');
    return (await withinTimeLimit(incrWithinWindowAtomic(`voice:key:${ip}`, RATE_WINDOW_SEC))) > KEY_CHECKS_PER_MINUTE;
  } catch (err) {
    log.warn({ err: nameAndMessage(err) }, 'voice_key_limit_unavailable');
    return false;
  }
}

// One script, so calls at the same moment cannot pass the limit together.
const ADMIT_NUMBER = `if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 1 then return 1 end if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end redis.call('SADD', KEYS[1], ARGV[1]) redis.call('EXPIRE', KEYS[1], ARGV[3]) return 1`;

/**
 * Whether the bot may call for this number: false for a new number once it has
 * used `VOICE_NUMBERS_MAX_PER_HOUR` in the hour. Numbers already used go on. Fails open.
 */
export async function admitVoiceNumber(principal: string, phone: string, log: FastifyBaseLogger): Promise<boolean> {
  try {
    const redis = await readyRedis();
    const key = `voice:admitted:${principal}:${Math.floor(Date.now() / (NUMBERS_WINDOW_SEC * 1000))}`;
    const admitted = await withinTimeLimit(
      redis.eval(ADMIT_NUMBER, 1, key, phoneDigest(phone), authConfig.voice_numbers_max_per_hour, NUMBERS_WINDOW_SEC),
    );
    if (Number(admitted) === 1) return true;
    log.error({ principal, metric: 'voice_numbers_per_hour' }, 'voice_numbers_limit_reached');
    return false;
  } catch (err) {
    log.warn({ err: nameAndMessage(err), principal }, 'voice_numbers_limit_unavailable');
    return true;
  }
}

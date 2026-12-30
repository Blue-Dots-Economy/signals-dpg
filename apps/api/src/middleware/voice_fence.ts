import z from '@dpg/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createHmac } from 'node:crypto';
import { authConfig } from '@/config';
import { findAccountByContact } from '@/services/accounts/onboard_account';
import { resolveVoiceCallerNumber } from '@/services/authz/voice_caller_number';
import { refuseVoice } from '@/services/authz/voice_fence';
import { isVoiceProfile, voiceContactId } from '@/services/authz/voice_scope';
import { sendProblem } from '@/utils/problem';

/**
 * The per-request half of the voice fence (#1050), attached by
 * `registerRouteAccess` last in the preHandler chain of every
 * `voice_allowed` route. A no-op for any caller that is not a voice bot.
 *
 * In order: the per-key rate limit, the caller's number, the many-numbers
 * alert, then the route's own check against the caller set. The rate limit
 * refuses in `log` mode too; every other refusal goes through `refuseVoice`,
 * so `VOICE_FENCE_MODE=log` only logs it.
 */

const RATE_WINDOW_SEC = 60;
const NUMBERS_WINDOW_SEC = 3600;
/** Longest a counter may hold a call up when a connected Redis does not answer. */
const COUNTER_TIME_LIMIT_MS = 300;

const ParticipantBody = z.object({
  email: z.string().optional(),
  item_id: z.string().optional(),
});
const PerformBody = z.object({
  source_item: z.object({ item_id: z.string(), item_network: z.string(), item_domain: z.string() }),
});
const ParticipantItems = z.object({ items: z.array(z.object({ item_id: z.string() }).loose()) }).loose();

// The caller's contact, for the onSend filter of `GET /admin/participant`.
const callerContacts = new WeakMap<FastifyRequest, string | null>();

export async function voice_fence_preHandler(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | undefined> {
  const principal = request.voice_caller?.principal;
  if (principal === undefined) return undefined;

  if (await overRateLimit(principal, request)) {
    // The longest wait: a window lasts a minute.
    reply.header('retry-after', String(RATE_WINDOW_SEC));
    return sendProblem(request, reply, 429, 'RATE_LIMITED', 'Too many requests; please try again later.');
  }

  const number = await resolveVoiceCallerNumber(request);
  if (!number.ok) return refuseVoice(request, reply, number.refusal);
  await countNumber(principal, number.phone, request);

  const contactId = await voiceContactId(number.phone);
  callerContacts.set(request, contactId);
  const route = `${request.method} ${request.routeOptions?.url ?? ''}`;
  if (route.endsWith('/admin/participant')) {
    return checkParticipant(request, reply, number.phone, contactId);
  }
  if (route.endsWith('/action/perform')) {
    return checkPerform(request, reply, contactId);
  }
  return undefined;
}

/**
 * `/admin/participant` (read and write): the account the request lands on
 * must be on the caller's contact (both routes look the email up first, so an
 * email naming someone else's account would reach that person), and a named
 * profile must be in the caller set.
 */
async function checkParticipant(
  request: FastifyRequest,
  reply: FastifyReply,
  phone: string,
  contactId: string | null,
): Promise<FastifyReply | undefined> {
  const body = ParticipantBody.safeParse(request.method === 'POST' ? request.body : request.query);
  if (!body.success) return undefined; // the route's own validation answers
  const email = body.data.email?.trim().toLowerCase() || null;
  const account = await findAccountByContact(email, phone);
  if (account && account.contactId !== contactId) {
    return refuseVoice(request, reply, {
      status: 403,
      code: 'VOICE_CONTACT_CHANGE_BLOCKED',
      message: "A voice caller may only act on the account holding the caller's number",
    });
  }
  const itemId = body.data.item_id;
  if (itemId !== undefined && !(await isVoiceProfile(itemId, contactId))) {
    return refuseVoice(request, reply, {
      status: 403,
      code: 'VOICE_PROFILE_NOT_CALLERS',
      message: "The profile is not the caller's",
    });
  }
  return undefined;
}

/** `POST /action/perform`: `source_item` must be in the caller set. */
async function checkPerform(
  request: FastifyRequest,
  reply: FastifyReply,
  contactId: string | null,
): Promise<FastifyReply | undefined> {
  const body = PerformBody.safeParse(request.body);
  if (!body.success) return undefined;
  const { item_id, item_network, item_domain } = body.data.source_item;
  if (await isVoiceProfile(item_id, contactId, { item_network, item_domain })) return undefined;
  return refuseVoice(request, reply, {
    status: 403,
    code: 'VOICE_PROFILE_NOT_CALLERS',
    message: "The source profile is not the caller's",
  });
}

/**
 * onSend for `GET /admin/participant`: drops the profiles outside the caller
 * set. In `log` mode it only logs how many it would drop. The response shape
 * is unchanged.
 */
export async function voice_fence_onSend(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): Promise<unknown> {
  if (request.voice_caller === undefined || reply.statusCode !== 200 || typeof payload !== 'string') {
    return payload;
  }
  if (!callerContacts.has(request)) return payload;
  const contactId = callerContacts.get(request) ?? null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return payload;
  }
  const body = ParticipantItems.safeParse(parsed);
  if (!body.success) return payload;
  const inSet = await Promise.all(body.data.items.map((item) => isVoiceProfile(item.item_id, contactId)));
  const kept = body.data.items.filter((_item, i) => inSet[i]);
  const dropped = body.data.items.length - kept.length;
  if (dropped === 0) return payload;
  if (authConfig.voice_fence_mode !== 'enforce') {
    request.log.warn(
      { voice_fence: 'VOICE_PROFILE_NOT_CALLERS', principal: request.voice_caller.principal, dropped },
      'voice_fence_would_refuse',
    );
    return payload;
  }
  return JSON.stringify({ ...body.data, items: kept });
}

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
async function overRateLimit(principal: string, request: FastifyRequest): Promise<boolean> {
  try {
    await readyRedis();
    const { incrWithinWindowAtomic } = await import('@/utils/rate_window');
    const count = await withinTimeLimit(incrWithinWindowAtomic(`voice:rl:${principal}`, RATE_WINDOW_SEC));
    return count > authConfig.voice_rate_limit_per_minute;
  } catch (err) {
    request.log.warn({ err: nameAndMessage(err), principal }, 'voice_rate_limit_unavailable');
    return false;
  }
}

/**
 * Adds the number (as an HMAC, never in clear) to the principal's hourly
 * HyperLogLog and, for each new number past
 * `VOICE_NUMBERS_ALERT_PER_HOUR`, warns with the count: one key calling for many numbers is a
 * leaked key or a bot looping. Fails open.
 */
async function countNumber(principal: string, phone: string, request: FastifyRequest): Promise<void> {
  try {
    await withinTimeLimit(addNumber(principal, phone, request));
  } catch (err) {
    request.log.warn({ err: nameAndMessage(err), principal }, 'voice_numbers_count_unavailable');
  }
}

async function addNumber(principal: string, phone: string, request: FastifyRequest): Promise<void> {
  const redis = await readyRedis();
  const hour = Math.floor(Date.now() / (NUMBERS_WINDOW_SEC * 1000));
  const key = `voice:nums:${principal}:${hour}`;
  // Keyed with AUTH_SECRET: a plain hash of a phone number is reversible by trying every number.
  const digest = createHmac('sha256', authConfig.secret).update(phone).digest('base64url');
  const added = await redis.pfadd(key, digest);
  if (added !== 1) return; // a number already counted this hour: no new alert
  await redis.expire(key, NUMBERS_WINDOW_SEC * 2);
  const count = await redis.pfcount(key);
  if (count > authConfig.voice_numbers_alert_per_hour) {
    request.log.warn({ principal, count, metric: 'voice_numbers_per_hour' }, 'voice_many_numbers');
  }
}

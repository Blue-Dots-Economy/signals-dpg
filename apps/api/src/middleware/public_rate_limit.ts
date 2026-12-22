import type { FastifyReply, FastifyRequest } from 'fastify';
import { authConfig } from '@/config';
import { callerChannel } from '@/services/authz/caller_channel';

/**
 * Per-IP fixed-window limiter for unauthenticated routes. Kong limits per route
 * in cluster deployments, but not every deployment has Kong, so this travels
 * with the app. Where both exist they stack; Kong's sees the real socket IP,
 * this one `trustProxy`'s reading of X-Forwarded-For.
 *
 * Fail-open: these are pre-login and federation paths, so a Redis outage
 * degrades to unlimited rather than locking everyone out. Never throws.
 *
 * @param name - Bucket name; also the log tag. Keep it route-shaped.
 * @param windowSec - Window length in seconds.
 */
export function public_rate_limit(
  name: string,
  maxPerWindow: number,
  windowSec = 60
) {
  return async function public_rate_limit_preHandler(
    request: FastifyRequest,
    reply: FastifyReply
  ) {
    try {
      // Lazy import: `utils/rate_window` opens a Redis connection on import,
      // which would force every route test using this guard to mock Redis.
      const { incrWithinWindow } = await import('@/utils/rate_window');
      const count = await incrWithinWindow(
        `public:rl:${name}:${request.ip}`,
        windowSec
      );
      if (count > maxPerWindow) {
        return reply.code(429).send({
          error: 'RATE_LIMITED',
          message: 'Too many requests; please try again later.',
        });
      }
    } catch (err) {
      request.log.warn(
        { err, limiter: name },
        'public rate-limit check unavailable; allowing request'
      );
    }
  };
}

/**
 * Per-org fixed-window limiter for a narrowed service client
 * (`SERVICE_NARROWED_CLIENT_IDS`): `QR_RATE_LIMIT_PER_MINUTE` requests a
 * minute for each acting org, so one org's form cannot use up another's
 * share. Every other caller passes untouched. Runs after acting_org; a
 * narrowed caller acts only for an org, so one with none is refused.
 *
 * Fail-open on a Redis error, like `public_rate_limit`. Never throws.
 */
export function narrowed_rate_limit() {
  return async function narrowed_rate_limit_preHandler(
    request: FastifyRequest,
    reply: FastifyReply
  ) {
    if (callerChannel(request) !== 'narrowed') return;
    const org = request.acting_org;
    if (!org) {
      return reply.code(400).send({
        error: 'MISSING_ACTING_ORG',
        message: 'x-acting-org-id header is required',
      });
    }
    try {
      const { incrWithinWindow } = await import('@/utils/rate_window');
      const count = await incrWithinWindow(`qr:rl:${org.org_id}`, 60);
      if (count > authConfig.qr_rate_limit_per_minute) {
        return reply.code(429).send({
          error: 'RATE_LIMITED',
          message: 'Too many requests; please try again later.',
        });
      }
    } catch (err) {
      request.log.warn(
        { err, limiter: 'narrowed' },
        'narrowed rate-limit check unavailable; allowing request'
      );
    }
  };
}

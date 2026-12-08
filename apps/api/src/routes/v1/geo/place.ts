import z, { GeoPlaceQuerySchema, GeoPlaceResponseSchema } from '@dpg/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { auth_middleware } from '@api/plugins/auth/auth_middleware';
import { geocodingConfig } from '@/config';
import { getCachedPlaceRef, setCachedPlaceRef } from '@/services/geocoding/geo_cache';
import { describeGeoError, GeoConfigError, GeoQuotaError } from '@/services/geocoding/geo_errors';
import { assertWithinDailyCap, SpendCapError } from '@/services/geocoding/geo_resolver';
import { placeWithMappls } from '@/services/geocoding/geocoders/mappls';
import { incrWithinWindow } from '@/utils/rate_window';

const ErrorResponse = z.object({
  error: z.string(),
  message: z.string(),
});

/** Validation and auth failures, which also carry the framework's `code`. */
const RequestErrorResponse = ErrorResponse.extend({
  code: z.string().optional(),
  statusCode: z.number().optional(),
});

type Fail = { status: 403 | 404 | 429 | 503; error: string; message: string };

function unavailable(request: FastifyRequest, reason: string, err?: unknown): Fail {
  request.log[reason === 'config_error' ? 'error' : reason === 'quota' ? 'warn' : 'info'](
    {
      operation: 'geo.place',
      status: err === undefined ? 'skipped' : 'failure',
      reason,
      ...(err === undefined ? {} : describeGeoError(err)),
    },
    'geo place unavailable',
  );
  return reason === 'config_error'
    ? { status: 503, error: 'GEO_CONFIG_ERROR', message: 'Place lookup is misconfigured' }
    : { status: 503, error: 'GEOCODER_UNAVAILABLE', message: 'Place lookup is temporarily unavailable; retry later' };
}

/**
 * Admits one provider call for the signed-in caller: the per-user minute limit,
 * then the `place` daily budget when `GEO_PLACE_DAILY_CAP` is set. Both fail
 * open on a Redis outage, as the other geocoding caps do.
 */
async function admit(request: FastifyRequest): Promise<Fail | null> {
  const caller = request.user?.id ?? request.service_client_id ?? request.ip;
  try {
    const count = await incrWithinWindow(`geo:rl:place:${caller}`, 60);
    if (count > geocodingConfig.place_user_per_minute) {
      return { status: 429, error: 'RATE_LIMITED', message: 'Too many place lookups; try again shortly' };
    }
  } catch (err) {
    request.log.warn({ err }, 'geo place rate limit unavailable; allowing request');
  }
  try {
    await assertWithinDailyCap(geocodingConfig.place_daily_cap, 'place');
  } catch (err) {
    if (err instanceof SpendCapError) return unavailable(request, 'spend_cap');
    throw err;
  }
  return null;
}

/** Maps a provider failure to the response the UI expects. */
function failureFor(request: FastifyRequest, err: unknown): Fail {
  if (err instanceof GeoConfigError) return unavailable(request, 'config_error', err);
  if (err instanceof GeoQuotaError) return unavailable(request, 'quota', err);
  if (err instanceof Error && err.name === 'TimeoutError') return unavailable(request, 'timeout', err);
  return unavailable(request, 'provider_error', err);
}

const send = (reply: FastifyReply, f: Fail) =>
  reply.status(f.status).send({ error: f.error, message: f.message });

const NOT_ALLOWED: Fail = {
  status: 403,
  error: 'GEO_PLACE_NOT_ALLOWED',
  message: 'Place lookup is available to signed-in users only',
};

const NOT_FOUND: Fail = { status: 404, error: 'LOCATION_NOT_RESOLVED', message: 'No place with this id' };

/**
 * The point of a place picked in the browser's place search, for providers
 * whose suggestions carry only a place id (Mappls). The lookup needs the
 * server key, so it runs here: browser sessions only (an `x-api-key` or
 * client-credentials caller is refused), rate-limited per user
 * and capped per day. Points and not-founds are cached; a cache hit costs no
 * provider call and counts against no limit.
 */
export const geo_place: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/place',
    method: 'GET',
    preHandler: auth_middleware,
    schema: {
      tags: ['geo'],
      querystring: GeoPlaceQuerySchema,
      response: {
        200: GeoPlaceResponseSchema,
        400: RequestErrorResponse,
        401: RequestErrorResponse,
        403: RequestErrorResponse,
        404: ErrorResponse,
        429: ErrorResponse,
        503: ErrorResponse,
      },
    },
    handler: async (request, reply) => {
      if (typeof request.headers['x-api-key'] === 'string' || request.service_client_id) {
        return send(reply, NOT_ALLOWED);
      }
      if (geocodingConfig.provider !== 'mappls') {
        return send(reply, {
          status: 404,
          error: 'GEO_PLACE_NOT_AVAILABLE',
          message: 'Place lookup through the API is not used by this deployment',
        });
      }
      const ref = request.query.ref.toUpperCase();
      const cached = await getCachedPlaceRef('mappls', ref, request.log);
      if (cached) return reply.status(200).send(cached);
      if (cached === null) return send(reply, NOT_FOUND);
      const refused = await admit(request);
      if (refused) return send(reply, refused);
      try {
        const point = await placeWithMappls(
          ref,
          geocodingConfig.api_key ?? '',
          geocodingConfig.place_timeout_ms,
        );
        await setCachedPlaceRef('mappls', ref, point, request.log);
        if (!point) return send(reply, NOT_FOUND);
        return reply.status(200).send(point);
      } catch (err) {
        return send(reply, failureFor(request, err));
      }
    },
  });
};

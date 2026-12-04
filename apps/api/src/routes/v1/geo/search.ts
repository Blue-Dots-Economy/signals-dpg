import z, {
  GeoPlaceQuerySchema,
  GeoPlaceResponseSchema,
  GeoSuggestQuerySchema,
  GeoSuggestResponseSchema,
  looksLikePIIMask,
} from '@dpg/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { auth_middleware } from '@api/plugins/auth/auth_middleware';
import { geocodingConfig } from '@/config';
import { GeoConfigError } from '@/services/geocoding/geo_errors';
import { assertWithinDailyCap, SpendCapError } from '@/services/geocoding/geo_resolver';
import { placeWithMappls, suggestWithMappls } from '@/services/geocoding/mappls';

const ErrorResponse = z.object({
  error: z.string(),
  message: z.string(),
});

const errorResponses = {
  404: ErrorResponse,
  429: ErrorResponse,
  503: ErrorResponse,
};

type Fail = { status: 404 | 429 | 503; error: string; message: string };

const NOT_AVAILABLE: Fail = {
  status: 404,
  error: 'GEO_SEARCH_NOT_AVAILABLE',
  message: 'Place search through the API is not used by this deployment',
};

/**
 * Admits one provider call for the signed-in caller: the per-user minute limit,
 * then the `suggest` daily budget. Both fail open on a Redis outage, as the
 * other geocoding caps do.
 */
async function admit(request: FastifyRequest): Promise<Fail | null> {
  const caller = request.user?.id ?? request.service_client_id ?? request.ip;
  try {
    // Lazy import: `utils/rate_window` opens a Redis connection on import.
    const { incrWithinWindow } = await import('@/utils/rate_window');
    const count = await incrWithinWindow(`geo:rl:suggest:${caller}`, 60);
    if (count > geocodingConfig.suggest_user_per_minute) {
      return { status: 429, error: 'RATE_LIMITED', message: 'Too many place searches; try again shortly' };
    }
  } catch (err) {
    request.log.warn({ err }, 'geo search rate limit unavailable; allowing request');
  }
  try {
    await assertWithinDailyCap(geocodingConfig.suggest_daily_cap, 'suggest');
  } catch (err) {
    if (err instanceof SpendCapError) return unavailable(request, 'spend_cap');
    throw err;
  }
  return null;
}

function unavailable(request: FastifyRequest, reason: string): Fail {
  request.log[reason === 'config_error' ? 'error' : 'info']({ reason }, 'geo search unavailable');
  return reason === 'config_error'
    ? { status: 503, error: 'GEO_CONFIG_ERROR', message: 'Place search is misconfigured' }
    : { status: 503, error: 'GEOCODER_UNAVAILABLE', message: 'Place search is temporarily unavailable; retry later' };
}

/** Maps a provider failure to the response the UI expects. */
function failureFor(request: FastifyRequest, err: unknown): Fail {
  if (err instanceof GeoConfigError) return unavailable(request, 'config_error');
  if (err instanceof Error && err.name === 'TimeoutError') return unavailable(request, 'timeout');
  return unavailable(request, 'provider_error');
}

const send = (reply: FastifyReply, f: Fail) =>
  reply.status(f.status).send({ error: f.error, message: f.message });

/**
 * Browser place search for providers whose search API can't be called from the
 * browser (Mappls: no CORS, and the key must stay on the server). Signed-in
 * callers only, rate-limited per user and capped per day; masked PII never
 * reaches the provider.
 */
export const geo_search: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/suggest',
    method: 'GET',
    preHandler: auth_middleware,
    schema: {
      tags: ['geo'],
      querystring: GeoSuggestQuerySchema,
      response: { 200: GeoSuggestResponseSchema, ...errorResponses },
    },
    handler: async (request, reply) => {
      if (geocodingConfig.provider !== 'mappls') return send(reply, NOT_AVAILABLE);
      const { q } = request.query;
      if (looksLikePIIMask(q)) return reply.status(200).send({ suggestions: [] });
      const refused = await admit(request);
      if (refused) return send(reply, refused);
      try {
        const suggestions = await suggestWithMappls(
          q,
          geocodingConfig.api_key ?? '',
          geocodingConfig.resolve_timeout_ms,
        );
        return reply.status(200).send({ suggestions });
      } catch (err) {
        return send(reply, failureFor(request, err));
      }
    },
  });

  fastify.route({
    url: '/place',
    method: 'GET',
    preHandler: auth_middleware,
    schema: {
      tags: ['geo'],
      querystring: GeoPlaceQuerySchema,
      response: { 200: GeoPlaceResponseSchema, ...errorResponses },
    },
    handler: async (request, reply) => {
      if (geocodingConfig.provider !== 'mappls') return send(reply, NOT_AVAILABLE);
      const refused = await admit(request);
      if (refused) return send(reply, refused);
      try {
        const point = await placeWithMappls(
          request.query.ref,
          geocodingConfig.api_key ?? '',
          geocodingConfig.resolve_timeout_ms,
        );
        if (!point) {
          return send(reply, {
            status: 404,
            error: 'LOCATION_NOT_RESOLVED',
            message: 'No place with this id',
          });
        }
        return reply.status(200).send(point);
      } catch (err) {
        return send(reply, failureFor(request, err));
      }
    },
  });
};

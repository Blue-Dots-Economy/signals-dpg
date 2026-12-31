import z, {
  MarkersBodySchema,
  MarkersQuerySchema,
  MarkerResponseSchema,
} from '@dpg/schemas';
import { FastifyReply, FastifyRequest } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  isServedDomainBinding,
  replyForUnservedDomain,
} from '@/utils/served_domain_guard';
import { fetchLocalMarkers } from '@/utils/item_fetch_runtime';
import { getNetworkConfigById } from '@/network_configs';
import { fetchMarkersAcrossInstances } from '@/utils/inter_instance_fetch';
import { peer_instance_guard } from '@/middleware/peer_instance_guard';
import { resolveTextSearchFields } from '@/utils/facet_guard';
import { apiConfig } from '@/config';

type FetchMarkersAggregateRequest = FastifyRequest<{
  Querystring: z.infer<typeof MarkersQuerySchema>;
}>;

type FetchMarkersLocalRequest = FastifyRequest<{
  Body: z.infer<typeof MarkersBodySchema>;
}>;

export const markers: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/item/markers',
    config: { rbac: { access: 'public' } },
    method: 'GET',
    schema: {
      tags: ['network'],
      query: MarkersQuerySchema,
      response: {
        200: z.object({
          meta: z.object({
            total: z.number(),
            limit: z.number(),
            offset: z.number(),
            partial: z.boolean(),
            unavailable_instances: z.string().array(),
          }),
          markers: MarkerResponseSchema.array(),
        }),
      },
    },
    handler: fetch_network_markers_handler,
  });

  fastify.route({
    url: '/item/markers_local',
    config: { rbac: { access: 'peer' } },
    method: 'POST',
    preHandler: peer_instance_guard,
    schema: {
      tags: ['network'],
      body: MarkersBodySchema,
      response: {
        200: z.object({
          meta: z.object({
            total: z.number(),
            limit: z.number(),
            offset: z.number(),
          }),
          markers: MarkerResponseSchema.array(),
        }),
      },
    },
    handler: fetch_local_markers_handler,
  });
};

const fetch_network_markers_handler = async (
  request: FetchMarkersAggregateRequest,
  reply: FastifyReply
) => {
  const {
    item_id,
    item_network,
    item_type,
    item_domain,
    item_instance_url,
    item_schema_url,
    item_state,
    item_latitude,
    item_longitude,
    radius_meters,
    min_lat,
    min_lng,
    max_lat,
    max_lng,
    limit,
    offset,
    cache_ttl_seconds,
    q,
    verified,
  } = request.query;

  try {
    const networkConfig = await getNetworkConfigById(item_network);
    const domainExists = networkConfig.domains.some(
      (domain: (typeof networkConfig.domains)[number]) =>
        domain.id === item_domain
    );

    if (!domainExists) {
      return await replyForUnservedDomain(reply, item_network, item_domain);
    }

    const result = await fetchMarkersAcrossInstances({
      networkConfig,
      filters: {
        item_id,
        item_network,
        item_type,
        item_domain,
        item_instance_url,
        item_schema_url,
        item_state,
        item_latitude,
        item_longitude,
        radius_meters,
        min_lat,
        min_lng,
        max_lat,
        max_lng,
        limit: Math.min(limit, apiConfig.markers_max_limit),
        offset,
        lifecycle_filter: 'live_only',
        verified,
        text_search: q
          ? { q, fields: resolveTextSearchFields(networkConfig, item_domain, item_type) }
          : undefined,
      },
      requestedCacheTtlSeconds: cache_ttl_seconds,
      log: request.log,
    });

    reply.header('x-network-partial', String(result.meta.partial));
    return reply.code(200).send(result);
  } catch (err) {
    request.log.error(
      { err, item_network, item_domain },
      'Failed to fetch markers across network instances'
    );

    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch markers across network instances',
    });
  }
};

const fetch_local_markers_handler = async (
  request: FetchMarkersLocalRequest,
  reply: FastifyReply
) => {
  const body = request.body;

  if (!isServedDomainBinding(body.item_network, body.item_domain)) {
    return await replyForUnservedDomain(
      reply,
      body.item_network,
      body.item_domain
    );
  }

  try {
    // The peer body carries only the raw `q`, never a field allowlist; this
    // instance resolves its own non-private field set from its own network
    // config rather than trusting the requesting peer.
    let textSearchFields: string[] = [];
    if (body.q) {
      const networkConfig = await getNetworkConfigById(body.item_network);
      textSearchFields = resolveTextSearchFields(
        networkConfig,
        body.item_domain,
        body.item_type
      );
    }

    return reply.code(200).send(
      await fetchLocalMarkers(
        {
          ...body,
          limit: Math.min(body.limit, apiConfig.markers_max_limit),
          lifecycle_filter: 'live_only',
          text_search: body.q ? { q: body.q, fields: textSearchFields } : undefined,
        },
        request.log
      )
    );
  } catch (err) {
    request.log.error(
      { err, item_network: body.item_network, item_domain: body.item_domain },
      'Failed to fetch local markers'
    );

    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch local markers',
    });
  }
};

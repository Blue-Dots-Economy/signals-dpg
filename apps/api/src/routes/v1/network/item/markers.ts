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
import { fetchLocalItems, fetchLocalMarkers } from '@/utils/item_fetch_runtime';
import { exchangeCopiesFor, isExchangeOnlyDomain } from '@/utils/exchange_copies';
import { isExchangeAdapterCaller } from '@/utils/exchange_adapter_caller';
import { getNetworkConfigById, getNetworkConfigs } from '@/network_configs';
import { fetchMarkersAcrossInstances } from '@/utils/inter_instance_fetch';
import { peer_instance_guard } from '@/middleware/peer_instance_guard';
import {
  resolveAllowedFacetFilters,
  resolveTextSearchFields,
} from '@/utils/facet_guard';
import { apiConfig, signalsSearchConfig } from '@/config';
import {
  searchSignals,
  type FacetValue,
  type SearchSignalsInput,
} from '@/services/signals_search_client';

// signals-search answers at most this many records per call, so one page of
// markers holds at most this many copies, from signals-search or from this
// instance's copies alike. The total still counts every copy.
const EXCHANGE_COPY_MARKER_LIMIT = 100;

type MarkersQuery = z.infer<typeof MarkersQuerySchema>;
type MarkerResponse = z.infer<typeof MarkerResponseSchema>;
type NetworkConfig = Awaited<ReturnType<typeof getNetworkConfigById>>;

type FetchMarkersAggregateRequest = FastifyRequest<{
  Querystring: z.infer<typeof MarkersQuerySchema>;
}>;

type FetchMarkersLocalRequest = FastifyRequest<{
  Body: z.infer<typeof MarkersBodySchema>;
}>;

export const markers: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/item/markers',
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
  } = request.query;

  try {
    // An unknown network (e.g. another exchange's id, under which its copies
    // are stored) is unserved, not a server error; a config load failure
    // still throws to the 500 below.
    const networkConfig = (await getNetworkConfigs()).find(
      (config) => config.id === item_network
    );
    const domainExists = networkConfig?.domains.some(
      (domain) => domain.id === item_domain
    );

    if (!networkConfig || !domainExists) {
      return await replyForUnservedDomain(reply, item_network, item_domain);
    }

    // Other exchanges' records come from signals-search /v2/discover,
    // alongside this network's own markers. `exchange_scope` keeps
    // own markers only (`local`) or copies only (`other`).
    // An exchange-only domain shows copies only: no own markers and no
    // fan-out to other instances of the network.
    const exchangeOnly = await isExchangeOnlyDomain(item_network, item_domain);
    const scope = exchangeOnly ? 'other' : request.query.exchange_scope ?? 'all';
    const pageLimit = Math.min(limit, apiConfig.markers_max_limit);
    // Own markers and copies are one list, own first: this page is
    // [offset, offset + pageLimit) of it, and total counts both. Copies are
    // asked for at least one record, so their total is known on every page.
    const copiesAt = (copyOffset: number, slots: number): Promise<CopyPage> =>
      scope === 'local'
        ? Promise.resolve(NO_COPIES)
        : fetchExchangeCopyMarkers(request, networkConfig, {
            offset: copyOffset,
            limit: Math.min(Math.max(slots, 1), EXCHANGE_COPY_MARKER_LIMIT),
          });
    // From offset 0 the copies start at 0 whatever the own total, so both
    // are read at once. fetchExchangeCopyMarkers never rejects.
    const earlyCopies = offset === 0 ? copiesAt(0, pageLimit) : undefined;

    const result = scope === 'other'
      ? {
          meta: {
            total: 0,
            limit: pageLimit,
            offset,
            partial: false,
            unavailable_instances: [] as string[],
          },
          markers: [] as MarkerResponse[],
        }
      : await fetchMarkersAcrossInstances({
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
        limit: pageLimit,
        offset,
        lifecycle_filter: 'live_only',
        text_search: q
          ? { q, fields: resolveTextSearchFields(networkConfig, item_domain, item_type) }
          : undefined,
      },
      requestedCacheTtlSeconds: cache_ttl_seconds,
      log: request.log,
    });

    const ownTotal = result.meta.total;
    // Slots the own markers leave on this page, by the own total rather than
    // the markers returned, so a partial fan-out never pulls copies forward.
    const slots = pageLimit - Math.min(pageLimit, Math.max(0, ownTotal - offset));
    const copyPage = earlyCopies
      ? await earlyCopies
      : await copiesAt(Math.max(0, offset - ownTotal), slots);
    const ownIds = new Set(result.markers.map((marker) => marker.item_id));
    const copies = copyPage.markers.filter((copy) => !ownIds.has(copy.item_id)).slice(0, slots);

    reply.header('x-network-partial', String(result.meta.partial));
    return reply.code(200).send(
      scope === 'local'
        ? result
        : {
            ...result,
            meta: { ...result.meta, total: ownTotal + copyPage.total },
            markers: [...result.markers, ...copies],
          }
    );
  } catch (err) {
    request.log.error(
      { err, query: request.query },
      'Failed to fetch markers across network instances'
    );

    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch markers across network instances',
    });
  }
};

type CopyRecord = {
  item_id: string;
  item_domain: string;
  item_instance_url: string | null;
  item_locations: MarkerResponse['item_locations'];
  item_type: string;
  item_state: Record<string, unknown>;
  item_network: string;
};

/** One page of copy markers, and how many copies match in all. */
type CopyPage = { markers: MarkerResponse[]; total: number };
const NO_COPIES: CopyPage = { markers: [], total: 0 };
/** Which copies a page asks for: their own offset and how many. */
type CopyWindow = { offset: number; limit: number };

/** A copy marker carries what its popup shows; it is stored under the id of
 *  the exchange that holds it. */
function toCopyMarkers(records: CopyRecord[], network: string): MarkerResponse[] {
  return records
    .filter((item) => item.item_network !== network && item.item_locations.length > 0)
    .map((item) => ({
      item_id: item.item_id,
      item_domain: item.item_domain,
      item_instance_url: item.item_instance_url,
      item_locations: item.item_locations,
      item_type: item.item_type,
      item_state: item.item_state,
      item_network: item.item_network,
    }));
}

/**
 * Other exchanges' records in the map's area, with what their popup shows:
 * from signals-search /v2/discover, or, when signals-search is not configured
 * or fails, from this instance's own copies by the same rule (EXCHANGE_NETWORK_ID).
 * Empty when the request cannot be expressed as a discover (no item type, or a
 * filter on one record or instance), or when neither source has copies: the
 * map then shows this network's own markers only. Never rejects: copies are
 * optional, so any failure here leaves the map with its own markers.
 */
async function fetchExchangeCopyMarkers(
  request: FetchMarkersAggregateRequest,
  networkConfig: NetworkConfig,
  window: CopyWindow
): Promise<CopyPage> {
  try {
    return await readExchangeCopyMarkers(request, networkConfig, window);
  } catch (err) {
    request.log.warn(
      { err, itemNetwork: request.query.item_network, itemDomain: request.query.item_domain },
      'other exchanges\' records for the map could not be read; own markers only'
    );
    return NO_COPIES;
  }
}

async function readExchangeCopyMarkers(
  request: FetchMarkersAggregateRequest,
  networkConfig: NetworkConfig,
  window: CopyWindow
): Promise<CopyPage> {
  const query = request.query;
  if (!query.item_type || query.item_id || query.item_instance_url || query.item_schema_url) {
    return NO_COPIES;
  }
  // The Exchange Adapter gets this exchange's own records only.
  if (await isExchangeAdapterCaller(request)) {
    return NO_COPIES;
  }
  if (signalsSearchConfig.url && signalsSearchConfig.api_key) {
    try {
      const input = buildCopySearchInput(query, query.item_type, networkConfig, window);
      const result = await searchSignals(input);
      return { markers: toCopyMarkers(result.items, query.item_network), total: result.meta.total };
    } catch (err) {
      request.log.warn(
        { err, itemNetwork: query.item_network, itemDomain: query.item_domain },
        'signals-search discover failed; other exchanges\' records for the map read from this instance'
      );
    }
  }
  return fetchLocalCopyMarkers(request, networkConfig, query.item_type, window);
}

/** This instance's copies of other exchanges' records in the map's area. */
async function fetchLocalCopyMarkers(
  request: FetchMarkersAggregateRequest,
  networkConfig: NetworkConfig,
  itemType: string,
  window: CopyWindow
): Promise<CopyPage> {
  const query = request.query;
  const exchangeCopies = await exchangeCopiesFor(query.item_network, { only: true });
  if (!exchangeCopies) return NO_COPIES;
  try {
    const result = await fetchLocalItems(
      {
        exchange_copies: exchangeCopies,
        item_network: query.item_network,
        item_domain: query.item_domain,
        item_type: itemType,
        item_state: query.item_state,
        item_latitude: query.item_latitude,
        item_longitude: query.item_longitude,
        radius_meters: query.radius_meters,
        min_lat: query.min_lat,
        min_lng: query.min_lng,
        max_lat: query.max_lat,
        max_lng: query.max_lng,
        limit: window.limit,
        offset: window.offset,
        lifecycle_filter: 'live_only',
        text_search: query.q
          ? { q: query.q, fields: resolveTextSearchFields(networkConfig, query.item_domain, itemType) }
          : undefined,
      },
      request.log
    );
    return {
      markers: toCopyMarkers(result.items as CopyRecord[], query.item_network),
      total: result.meta.total,
    };
  } catch (err) {
    request.log.warn(
      { err, itemNetwork: query.item_network, itemDomain: query.item_domain },
      'Other exchanges\' records not added to the map: reading this instance\'s copies failed'
    );
    return NO_COPIES;
  }
}

function buildCopySearchInput(
  query: MarkersQuery,
  itemType: string,
  networkConfig: NetworkConfig,
  window: CopyWindow
): SearchSignalsInput {
  const selections = Object.entries(query.item_state ?? {}).flatMap(([field, value]) => {
    const values = (Array.isArray(value) ? value : [value]).filter(
      (entry): entry is FacetValue =>
        typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean'
    );
    return values.length > 0 ? [{ field, values }] : [];
  });
  const hasBbox = query.min_lat !== undefined;
  const hasCenter = query.item_latitude !== undefined && query.item_longitude !== undefined;
  const hasRadius = hasCenter && query.radius_meters !== undefined;

  return {
    network: query.item_network,
    domain: query.item_domain,
    itemType,
    ...(query.q ? { q: query.q } : {}),
    filters: resolveAllowedFacetFilters(networkConfig, query.item_domain, itemType, selections),
    ...(hasBbox
      ? { minLat: query.min_lat, minLng: query.min_lng, maxLat: query.max_lat, maxLng: query.max_lng }
      : {}),
    // A centre with a radius filters; a centre alone only orders, as for own markers.
    ...(hasRadius
      ? { lat: query.item_latitude, lng: query.item_longitude, distanceMeters: query.radius_meters }
      : {}),
    ...(hasCenter && !hasRadius
      ? { orderingLat: query.item_latitude, orderingLng: query.item_longitude }
      : {}),
    // Copies only: own records come from this instance's own markers.
    exchangeScope: 'other' as const,
    limit: window.limit,
    offset: window.offset,
  };
}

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
      { err, body: request.body },
      'Failed to fetch local markers'
    );

    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch local markers',
    });
  }
};

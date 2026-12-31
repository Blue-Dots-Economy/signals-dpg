import z, { DiscoverItemsBodySchema, DiscoverResponseSchema } from '@dpg/schemas';
import { FastifyReply, FastifyRequest } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  isServedDomainBinding,
  replyForUnservedDomain,
} from '@/utils/served_domain_guard';
import { getNetworkConfigById } from '@/network_configs';
import { discoverItems } from '@/services/discover_items';
import { isExchangeAdapterCaller } from '@/utils/exchange_adapter_caller';
import { isExchangeOnlyDomain } from '@/utils/exchange_copies';

type DiscoverItemsRequest = FastifyRequest<{
  Body: z.infer<typeof DiscoverItemsBodySchema>;
}>;

/**
 * Public `/network/item/discover` BFF: signals-search first, native fetch as
 * fallback. Unauthenticated like `/network/item/fetch`; it returns only the
 * masked public `item_state`.
 *
 * Design: docs/architecture/http-discover.md
 */
export const discover: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/item/discover',
    config: { rbac: { access: 'public' } },
    method: 'POST',
    schema: {
      tags: ['network'],
      body: DiscoverItemsBodySchema,
      response: {
        200: DiscoverResponseSchema,
      },
    },
    handler: discover_items_handler,
  });
};

const discover_items_handler = async (
  request: DiscoverItemsRequest,
  reply: FastifyReply
) => {
  const body = request.body;

  // An exchange-only domain is browsable as copies of other exchanges'
  // records only; any other unserved domain is refused.
  const served = isServedDomainBinding(body.item_network, body.item_domain);
  const exchangeOnly = !served && (await isExchangeOnlyDomain(body.item_network, body.item_domain));
  if (!served && !exchangeOnly) {
    return await replyForUnservedDomain(reply, body.item_network, body.item_domain);
  }

  try {
    const networkConfig = await getNetworkConfigById(body.item_network);

    // The Exchange Adapter gets this exchange's own records only, never copies
    // of other exchanges' records. Everyone else gets both.
    // If the key cannot be checked, answer as for the Adapter: own records
    // only, so the Adapter never receives copies, and the request still answers.
    const adapterCaller = await isExchangeAdapterCaller(request).catch((err: unknown) => {
      request.log.warn({ err }, 'API key could not be checked; discover returns own records only');
      return true;
    });

    // An exchange-only domain holds no records of this exchange, so the
    // Adapter, which may only receive this exchange's own records, gets none.
    if (exchangeOnly && adapterCaller) {
      return reply.code(200).send({
        meta: {
          total: 0,
          limit: body.limit,
          offset: body.offset,
          source: 'signals_search' as const,
          degraded: false,
          anchor_applied: false,
        },
        items: [],
      });
    }

    // Validate item_type up front: an unknown one otherwise throws inside
    // resolveAllowedFacetFilters and becomes a 500 that logs the client's body
    // at error level.
    const domainConfig = networkConfig.domains.find(
      (entry) => entry.id === body.item_domain
    );
    if (!domainConfig || domainConfig.item_schemas?.[body.item_type] === undefined) {
      return reply.code(400).send({
        error: 'INVALID_ITEM_TYPE',
        message: `item_type "${body.item_type}" is not defined for domain "${body.item_domain}" in network "${body.item_network}".`,
      });
    }

    return reply.code(200).send(await discoverItems(body, networkConfig, request.log, { ownOnly: adapterCaller, exchangeOnly }));
  } catch (err) {
    request.log.error(
      { err, item_network: body.item_network, item_domain: body.item_domain },
      'Failed to discover items'
    );

    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to discover items',
    });
  }
};

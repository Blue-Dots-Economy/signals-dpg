import z from '@dpg/schemas';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getConfiguredNetworkSchemas } from '@/network_schema_cache';
import { isServedDomainBinding } from '@/utils/served_domain_guard';
import { getFeatureConfig } from '@/feature_configs';
import { apiConfig } from '@/config';

const ReadSchemasQuerySchema = z.object({
  network: z.string().optional(),
  domain: z.string().optional(),
  item_type: z.string().optional(),
  schema_url: z.string().optional(),
  include_config: z.enum(['true', 'false']).optional(),
});

export const fetch_schemas: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/schemas',
    config: { rbac: { access: 'public' } },
    method: 'GET',
    schema: {
      tags: ['network'],
      querystring: ReadSchemasQuerySchema,
    },
    handler: async (request, reply) => {
      const schemas = await getConfiguredNetworkSchemas();
      const query = request.query as z.infer<typeof ReadSchemasQuerySchema>;

      const entries = schemas
        .filter((entry) => {
          if (query.network && entry.network !== query.network) {
            return false;
          }

          if (query.domain && entry.domain !== query.domain) {
            return false;
          }

          if (query.item_type && entry.item_type !== query.item_type) {
            return false;
          }

          if (query.schema_url && entry.schema_url !== query.schema_url) {
            return false;
          }

          return true;
        })
        // `served` on each domain item schema says whether this instance serves
        // that network/domain (SERVED_DOMAINS), so the exchange handshake
        // publishes only served packs. Additive: nothing else changes.
        .map((entry) =>
          entry.kind === 'domain_item_schema' && entry.network && entry.domain
            ? { ...entry, served: isServedDomainBinding(entry.network, entry.domain) }
            : entry
        );

      if (query.include_config !== 'true') return reply.send(entries);

      const config = await getFeatureConfig();
      const network = apiConfig.served_domains[0]?.network;
      const configEntry =
        config && network && (!query.network || query.network === network)
          ? [{ cache_key: `config:${network}`, kind: 'config', network, schema: config }]
          : [];
      return reply.send([...entries, ...configEntry]);
    },
  });
};

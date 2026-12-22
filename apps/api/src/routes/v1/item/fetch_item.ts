import z, {
  compareCodeUnits,
  hiddenFields,
  FetchItemsQuerySchema,
  ItemResponseSchema,
} from '@dpg/schemas';
import { FastifyReply, FastifyRequest } from 'fastify';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import {
  isServedDomainBinding,
  replyForUnservedDomain,
} from '@/utils/served_domain_guard';
import { fetchLocalItems } from '@/utils/item_fetch_runtime';
import { itemSchemaProperties, loadVerificationRows } from '@/services/verification/records';
import { getVerificationSettings } from '@/feature_configs';
import { is_populated } from '@/services/metrics/profile_completion.js';
import { getCachedLocalItemFetch } from '@/utils/item_fetch_cache';

type FetchItemsRequest = FastifyRequest<{
  Querystring: z.infer<typeof FetchItemsQuerySchema>;
}>;

export const fetch_items: FastifyPluginAsyncZod = async function (fastify) {
  fastify.route({
    url: '/fetch',
    config: { rbac: { access: 'signed_in' } },
    method: 'GET',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['item'],
      query: FetchItemsQuerySchema,
      response: {
        200: z.object({
          meta: z.object({
            total: z.number(),
            limit: z.number(),
            offset: z.number(),
          }),
          items: ItemResponseSchema.extend({
            // The subject is a minor whose guardian (the owner) holds the profile (#1095).
            subject_is_minor: z.boolean(),
            verification: z
              .object({
                status: z.enum(['pending', 'verified', 'not_applicable']),
                verified_fields: z.array(z.string()),
              })
              .optional(),
          }).array(),
        }),
      },
    },
    handler: fetch_items_handler as any,
  });
};

export const fetch_item = fetch_items;

const fetch_items_handler = async (
  request: FetchItemsRequest,
  reply: FastifyReply
) => {
  const userId = request.user?.id;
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
    limit,
    offset,
    include_retired,
  } = request.query;

  if (!userId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required to fetch items',
    });
  }

  if (!isServedDomainBinding(item_network, item_domain)) {
    return await replyForUnservedDomain(reply, item_network, item_domain);
  }

  try {
    const filters = {
      item_id,
      item_network,
      item_type,
      item_domain,
      created_by: userId,
      item_instance_url,
      item_schema_url,
      item_state,
      item_latitude,
      item_longitude,
      radius_meters,
      limit,
      offset,
      includePrivateState: true,
      owner_view: true,
      // Owner "My Profiles" list never shows a retired profile. The
      // login-redirect check opts in via include_retired so a retired-only user
      // counts as "already set up" and is not sent to create.
      exclude_retired: !include_retired,
    };
    const result = await getCachedLocalItemFetch(filters, () =>
      fetchLocalItems(filters)
    );

    return reply.code(200).send(await withOwnerVerification(normalizeFetchItemsResponse(result)));
  } catch (err) {
    request.log.error({ err, query: request.query }, 'Failed to fetch items');

    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch items',
    });
  }
};

function normalizeFetchItemsResponse(
  response: Awaited<ReturnType<typeof fetchLocalItems>>
) {
  return {
    ...response,
    items: response.items.map((item) => ({
      ...item,
      created_at:
        item.created_at instanceof Date
          ? item.created_at
          : new Date(item.created_at),
      updated_at:
        item.updated_at instanceof Date
          ? item.updated_at
          : new Date(item.updated_at),
    })),
  };
}

/**
 * Adds the owner's view of verification: the status and the ticked fields only.
 * Who verified, when, hashes and the record are never returned to the participant.
 */
async function withOwnerVerification(response: ReturnType<typeof normalizeFetchItemsResponse>) {
  const keys = response.items.map((item) => ({
    network: item.item_network,
    domain: item.item_domain,
    itemType: item.item_type,
    itemId: item.item_id,
  }));
  const records = await loadVerificationRows(keys);
  const items = await Promise.all(
    response.items.map(async (item) => {
      const settings = await getVerificationSettings(item.item_network, item.item_domain);
      if (!settings) return { ...item, verification: { status: 'not_applicable' as const, verified_fields: [] } };
      const active = records.get(item.item_id)?.active;
      if (!active) return { ...item, verification: { status: 'pending' as const, verified_fields: [] } };
      const properties = await itemSchemaProperties({ network: item.item_network, domain: item.item_domain, itemType: item.item_type });
      const hidden = new Set(hiddenFields(properties, item.item_state));
      const recheck = new Set(active.fieldsToCheckAgain);
      const verified_fields = Object.keys(active.attributes)
        .filter((field) => !recheck.has(field) && !hidden.has(field) && is_populated(item.item_state[field]))
        .sort(compareCodeUnits);
      return { ...item, verification: { status: 'verified' as const, verified_fields } };
    }),
  );
  return { ...response, items };
}

import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { create_item } from '@/routes/v1/item/create_item';
import { fetch_item } from '@/routes/v1/item/fetch_item';
import { update_item } from '@/routes/v1/item/update_item';
import { delete_item } from '@/routes/v1/item/delete_item';
import { item_lifecycle } from '@/routes/v1/item/lifecycle';
import { move_custodian } from '@/routes/v1/item/move_custodian';

const item_routes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.register(create_item);
  fastify.register(fetch_item);
  fastify.register(update_item);
  fastify.register(delete_item);
  fastify.register(item_lifecycle);
  fastify.register(move_custodian);
};

export default item_routes;

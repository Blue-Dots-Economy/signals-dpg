import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { move_custodian } from '@/routes/v1/item/move_custodian';

// Only the custodian move is left under `/item`; the rest moved to `/items`
// (signals-dpg#1060).
const item_routes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.register(move_custodian);
};

export default item_routes;

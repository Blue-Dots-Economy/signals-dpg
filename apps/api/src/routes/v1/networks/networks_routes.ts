import type { FastifyPluginAsync } from 'fastify';
import { get_network_labels } from './get_network_labels';

/** `/api/v1/networks` (signals-dpg#809): read-only network resources. */
const networks_routes: FastifyPluginAsync = async (fastify) => {
  fastify.register(get_network_labels);
};

export default networks_routes;

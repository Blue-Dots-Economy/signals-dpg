import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { geo_resolve } from '@/routes/v1/geo/resolve';
import { geo_search } from '@/routes/v1/geo/search';

const geo_routes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.register(geo_resolve);
  fastify.register(geo_search);
};

export default geo_routes;

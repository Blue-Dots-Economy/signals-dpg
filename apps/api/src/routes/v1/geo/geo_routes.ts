import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { geo_resolve } from '@/routes/v1/geo/resolve';
import { geo_place } from '@/routes/v1/geo/place';

const geo_routes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.register(geo_resolve);
  fastify.register(geo_place);
};

export default geo_routes;

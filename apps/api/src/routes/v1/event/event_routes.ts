import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { fetch_events } from '@/routes/v1/event/fetch_events';

const event_routes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.register(fetch_events);
};

export default event_routes;

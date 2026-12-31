import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { voiceErrorHandler } from '@/utils/voice_answer';
import { read_voice_caller } from './read_voice_caller';
import { save_voice_profiles } from './save_voice_profiles';
import { save_voice_requests } from './save_voice_requests';
import { search_voice_listings } from './search_voice_listings';

/**
 * The calls a voice bot makes for the person on the line. The bot, the caller
 * and the profile are checked by `middleware/voice_checks.ts`, attached to
 * every route here; every answer has the shape in `utils/voice_answer.ts`.
 */
const voice_routes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.setErrorHandler(voiceErrorHandler);
  fastify.register(read_voice_caller);
  fastify.register(search_voice_listings);
  fastify.register(save_voice_profiles);
  fastify.register(save_voice_requests);
};

export default voice_routes;

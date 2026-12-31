import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ReadVoiceCallerQuery, ReadVoiceCallerResponse } from '@dpg/schemas';
import { readVoiceCaller } from '@/services/voice/read_caller';

export const read_voice_caller: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/caller',
    method: 'GET',
    config: { rbac: { access: 'voice' } },
    schema: {
      operationId: 'readVoiceCaller',
      tags: ['voice'],
      summary: 'Read the caller, their profiles and requests',
      description:
        'What a voice bot needs at the start of a call: the consent on file for the person on the call, the profiles they own or are named on, and what each one allows. No phone number or email address is ever returned.',
      querystring: ReadVoiceCallerQuery,
      response: { 200: ReadVoiceCallerResponse },
    },
    handler: async (request, reply) => {
      if (!request.voice) throw new Error('the voice checks did not run');
      const data = await readVoiceCaller(request.voice, request.query, request.log);
      return reply.code(200).send({ ok: true, data });
    },
  });
};

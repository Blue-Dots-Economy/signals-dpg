import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  ChangeVoiceRequestStatusBody,
  CreateVoiceRequestBody,
  VoiceRequestParams,
  VoiceRequestResponse,
  type VoiceRequestData,
} from '@dpg/schemas';
import { readVoiceRequest } from '@/services/voice/read_caller';
import { findRepeat, repeatScope } from '@/services/voice/repeats';
import {
  changeVoiceRequestStatus,
  createVoiceRequest,
  readRequestRow,
  REQUEST_NOT_FOUND,
  type SavedRequest,
} from '@/services/voice/save_request';
import { findVoiceProfile, type VoiceCaller } from '@/services/voice/voice_caller';
import type { VoiceRefusal } from '@/utils/voice_answer';

type Answer = { ok: true; data: VoiceRequestData } | ({ ok: false } & VoiceRefusal);

/** The request as it is after the change. */
async function answerWith(request: FastifyRequest, saved: SavedRequest | VoiceRefusal): Promise<Answer> {
  if ('code' in saved) return { ok: false, ...saved };
  const row = await readRequestRow(saved.action_id);
  if (row === null) return { ok: false, ...REQUEST_NOT_FOUND };
  return { ok: true, data: { request: await readVoiceRequest(saved.caller, saved.profile, row, request.log) } };
}

export const save_voice_requests: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/requests',
    method: 'POST',
    config: { rbac: { access: 'voice' } },
    schema: {
      operationId: 'createVoiceRequest',
      tags: ['voice'],
      summary: "Send a request from one of the caller's profiles to a listing",
      description:
        'The profile owner and anyone it names can. The same body sent again in the same call makes nothing new and answers with the first request.',
      body: CreateVoiceRequestBody,
      response: { 200: VoiceRequestResponse },
    },
    handler: async (request, reply) => {
      const { voice: caller, voice_client_id, voice_call_id, body } = request;
      if (!caller || voice_client_id === undefined) throw new Error('the voice checks did not run');
      const scope = repeatScope({
        route: 'voice.requests.create',
        client_id: voice_client_id,
        phone: caller.phone,
        call_id: voice_call_id,
        body,
      });
      const first = await findRepeat(scope);
      return reply
        .code(200)
        .send(
          first === null
            ? await answerWith(request, await createVoiceRequest(request, caller, body, scope))
            : await answerRepeat(request, caller, body.item_id, first),
        );
    },
  });

  fastify.route({
    url: '/requests/:action_id/status',
    method: 'POST',
    config: { rbac: { access: 'voice' } },
    schema: {
      operationId: 'changeVoiceRequestStatus',
      tags: ['voice'],
      summary: "Accept, reject or withdraw a request on one of the caller's profiles",
      description:
        'The receiver accepts or rejects it; the sender withdraws it until it is answered. Setting the status it already has changes nothing.',
      params: VoiceRequestParams,
      body: ChangeVoiceRequestStatusBody,
      response: { 200: VoiceRequestResponse },
    },
    handler: async (request, reply) => {
      const { voice: caller, params, body } = request;
      if (!caller) throw new Error('the voice checks did not run');
      const saved = await changeVoiceRequestStatus(request, caller, params.action_id, body);
      return reply.code(200).send(await answerWith(request, saved));
    },
  });
};

async function answerRepeat(
  request: FastifyRequest,
  caller: VoiceCaller,
  itemId: string,
  action_id: string,
): Promise<Answer> {
  const profile = await findVoiceProfile(caller, itemId);
  return answerWith(request, profile === null ? REQUEST_NOT_FOUND : { caller, profile, action_id });
}

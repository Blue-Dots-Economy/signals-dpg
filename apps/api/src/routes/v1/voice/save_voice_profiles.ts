import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import {
  ChangeVoiceProfileStatusBody,
  CreateVoiceProfileBody,
  UpdateVoiceProfileBody,
  VoiceProfileParams,
  VoiceProfileResponse,
  type VoiceProfileData,
} from '@dpg/schemas';
import { isIdempotencyConflict } from '@/services/idempotency';
import { readVoiceProfile } from '@/services/voice/read_caller';
import { findRepeat, repeatScope } from '@/services/voice/repeats';
import { changeVoiceProfileStatus, createVoiceProfile, updateVoiceProfile } from '@/services/voice/save_profile';
import { chooseKind, listingKinds } from '@/services/voice/search_listings';
import { findVoiceCaller, type VoiceCaller } from '@/services/voice/voice_caller';
import { memoizeNetworkConfigs } from '@/utils/network_config_memo';
import { CALLER_REFUSALS, PROFILE_NOT_FOUND, type VoiceRefusal } from '@/utils/voice_answer';

type Answer = { ok: true; data: VoiceProfileData } | ({ ok: false } & VoiceRefusal);

const refused = (refusal: VoiceRefusal): Answer => ({ ok: false, ...refusal });

/** The profile as it is after the change. */
async function answerWith(
  request: FastifyRequest,
  caller: VoiceCaller,
  itemId: string,
  query: Parameters<typeof readVoiceProfile>[2],
  message?: string,
): Promise<Answer> {
  const data = await readVoiceProfile(caller, itemId, query, request.log);
  return data === null ? refused(PROFILE_NOT_FOUND) : { ok: true, data: { ...data, ...(message && { message }) } };
}

export const save_voice_profiles: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/profiles',
    method: 'POST',
    config: { rbac: { access: 'voice' } },
    schema: {
      operationId: 'createVoiceProfile',
      tags: ['voice'],
      summary: 'Create a profile for the caller',
      description:
        'Opens an account too when the caller has none. The same body sent again in the same call makes nothing new and answers with the first profile.',
      body: CreateVoiceProfileBody,
      response: { 200: VoiceProfileResponse },
    },
    handler: async (request, reply) => {
      return reply.code(200).send(await create(request, request.body));
    },
  });

  fastify.route({
    url: '/profiles/:item_id',
    method: 'POST',
    config: { rbac: { access: 'voice' } },
    schema: {
      operationId: 'updateVoiceProfile',
      tags: ['voice'],
      summary: "Change one of the caller's profiles",
      description:
        'Only its owner can. Fields that are not sent stay as they are. Phone numbers and email addresses are changed in the app.',
      params: VoiceProfileParams,
      body: UpdateVoiceProfileBody,
      response: { 200: VoiceProfileResponse },
    },
    handler: async (request, reply) => {
      const { voice: caller, voice_profile: profile, body } = request;
      if (!caller || !profile) throw new Error('the voice checks did not run');
      const result = await updateVoiceProfile(request, caller, profile, body);
      return reply
        .code(200)
        .send(
          'code' in result
            ? refused(result)
            : await answerWith(request, caller, profile.item_id, { fields: body.fields }, result.message),
        );
    },
  });

  fastify.route({
    url: '/profiles/:item_id/status',
    method: 'POST',
    config: { rbac: { access: 'voice' } },
    schema: {
      operationId: 'changeVoiceProfileStatus',
      tags: ['voice'],
      summary: "Pause or unpause one of the caller's profiles",
      description: 'Its owner and anyone it names can. Setting the status it already has changes nothing.',
      params: VoiceProfileParams,
      body: ChangeVoiceProfileStatusBody,
      response: { 200: VoiceProfileResponse },
    },
    handler: async (request, reply) => {
      const { voice: caller, voice_profile: profile, body } = request;
      if (!caller || !profile) throw new Error('the voice checks did not run');
      const refusal = await changeVoiceProfileStatus(request, caller, profile, body.status);
      return reply.code(200).send(refusal ? refused(refusal) : await answerWith(request, caller, profile.item_id, {}));
    },
  });
};

async function create(request: FastifyRequest, body: CreateVoiceProfileBody): Promise<Answer> {
  const { voice: caller, voice_client_id, voice_call_id } = request;
  if (!caller || voice_client_id === undefined) throw new Error('the voice checks did not run');
  const query = { matches: body.include === 'matches', fields: body.fields, limit: body.limit };
  const scope = repeatScope({
    route: 'voice.profiles.create',
    client_id: voice_client_id,
    phone: caller.phone,
    call_id: voice_call_id,
    body,
  });
  const first = await findRepeat(scope);
  if (first !== null) return answerWith(request, caller, first, query);

  const configOf = memoizeNetworkConfigs((err, network) =>
    request.log.warn({ err, network }, 'network config unavailable for a voice profile'),
  );
  const kind = chooseKind(await listingKinds(configOf, null), body);
  if ('code' in kind) return refused(kind);
  try {
    const saved = await createVoiceProfile(request, caller, kind, body, scope);
    return 'code' in saved ? refused(saved) : await answerWith(request, saved.caller, saved.item_id, query, saved.message);
  } catch (err) {
    // The same request sent twice at once: the other one made the profile.
    const winner = isIdempotencyConflict(err) ? await findRepeat(scope) : null;
    if (winner === null) throw err;
    const now = await findVoiceCaller(caller.phone);
    return typeof now === 'string' ? refused(CALLER_REFUSALS[now]) : answerWith(request, now, winner, query);
  }
}

import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { SearchVoiceListingsBody, SearchVoiceListingsResponse } from '@dpg/schemas';
import { chooseKind, listingKinds, searchListings } from '@/services/voice/search_listings';
import { findVoiceProfile } from '@/services/voice/voice_caller';
import { memoizeNetworkConfigs } from '@/utils/network_config_memo';
import { PROFILE_NOT_FOUND } from '@/utils/voice_answer';

export const search_voice_listings: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/search',
    method: 'POST',
    config: { rbac: { access: 'voice' } },
    schema: {
      operationId: 'searchVoiceListings',
      tags: ['voice'],
      summary: 'Search listings for the caller',
      description:
        "Top public listings, by words or for one of the caller's profiles. Listings that already have an open request, and the caller's own, are left out.",
      body: SearchVoiceListingsBody,
      response: { 200: SearchVoiceListingsResponse },
    },
    handler: async (request, reply) => {
      const { voice: caller, body, log } = request;
      if (!caller) throw new Error('the voice checks did not run');
      const configOf = memoizeNetworkConfigs((err, network) =>
        log.warn({ err, network }, 'network config unavailable for a voice search'),
      );
      const profile = body.item_id === undefined ? null : await findVoiceProfile(caller, body.item_id);
      if (body.item_id !== undefined && profile === null) {
        return reply.code(200).send({ ok: false, ...PROFILE_NOT_FOUND });
      }
      const kind = chooseKind(await listingKinds(configOf, profile), body);
      if ('code' in kind) return reply.code(200).send({ ok: false, ...kind });
      const { q, fields, limit } = body;
      const data = await searchListings({ caller, profile, kind, q, fields, limit }, configOf, log);
      return reply.code(200).send({ ok: true, data });
    },
  });
};

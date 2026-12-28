import type { FastifyPluginAsync } from 'fastify';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { acting_org_preHandler_optional } from '@/middleware/acting_org_optional';
import { get_item } from './get_item';
import { list_items } from './list_items';
import { post_items } from './post_items';
import { patch_item } from './patch_item';
import { delete_draft_item } from './delete_draft_item';
import { post_item_lifecycle } from './post_item_lifecycle';
import { assign_subject } from './assign_subject';
import { move_custodian } from './move_custodian';
import { put_item_verification } from './put_item_verification';

/**
 * `/api/v1/items` (signals-dpg#1060): one set of item routes for the signed-in
 * owner and for an org acting for the person. Auth and acting-org run at plugin
 * level, as in `action_routes.ts`: plugin-level `preHandler` hooks run before
 * the route-level chain, so `request.user` and `request.acting_org` are set
 * before any handler reads the caller.
 */
const items_routes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', auth_middleware_if_enabled);
  fastify.addHook('preHandler', acting_org_preHandler_optional);

  // PATCH takes JSON Merge Patch (RFC 7396); its body is plain JSON.
  fastify.addContentTypeParser(
    'application/merge-patch+json',
    { parseAs: 'string' },
    fastify.getDefaultJsonParser('error', 'error'),
  );

  fastify.register(post_items);
  fastify.register(list_items);
  fastify.register(get_item);
  fastify.register(patch_item);
  fastify.register(delete_draft_item);
  fastify.register(post_item_lifecycle);
  fastify.register(assign_subject);
  fastify.register(move_custodian);
  fastify.register(put_item_verification);
};

export default items_routes;

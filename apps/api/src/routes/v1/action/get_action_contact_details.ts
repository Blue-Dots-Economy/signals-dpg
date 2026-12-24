import { eq } from 'drizzle-orm';
import z, { ActionContactDetailsParamsSchema, ActionContactDetailsResponseSchema } from '@dpg/schemas';
import { item_actions } from '@dpg/database';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { pii_reveal_audit } from '@api/db/postgres/schema';
import { normalizeDates, resolveActionContact } from '@/services/actions/action_contact';

type Params = z.infer<typeof ActionContactDetailsParamsSchema>;

type Req = FastifyRequest<{ Params: Params }>;

export const get_action_contact_details: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/:action_id/contact-details',
    config: { rbac: { access: 'signed_in' } },
    method: 'GET',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['action'],
      params: ActionContactDetailsParamsSchema,
      response: {
        200: ActionContactDetailsResponseSchema,
      },
    },
    handler: get_action_contact_details_handler,
  });
};

export const get_action_contact_details_handler = async (
  request: Req,
  reply: FastifyReply
) => {
  const userId = request.user?.id;
  if (!userId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required',
    });
  }

  const { action_id } = request.params;

  const [action] = await db
    .select()
    .from(item_actions)
    .where(eq(item_actions.action_id, action_id))
    .limit(1);

  if (!action) {
    return reply.code(404).send({
      error: 'ACTION_NOT_FOUND',
      message: 'Action does not exist on this instance',
    });
  }

  const callerIsSource = action.source_item_owner === userId;
  const callerIsTarget = action.target_item_owner === userId;
  if (!callerIsSource && !callerIsTarget) {
    return reply.code(403).send({
      error: 'NOT_ACTION_PARTICIPANT',
      message: 'Caller is not a participant in this action',
    });
  }

  const outcome = await resolveActionContact(action, callerIsSource ? 'source' : 'target', userId, request.log);
  switch (outcome.kind) {
    case 'cross_instance':
      return reply.code(501).send({
        error: 'CROSS_INSTANCE_REVEAL_NOT_SUPPORTED',
        message: 'Reveal for cross-instance actions is not yet supported',
      });
    case 'other_missing':
      return reply.code(404).send({
        error: 'OTHER_ITEM_NOT_FOUND',
        message: 'Other-actor item missing locally despite same instance',
      });
    case 'interaction_unresolved':
      return reply.code(500).send({
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to resolve action interaction',
      });
    case 'not_revealable':
      return reply.code(403).send({
        error: 'PII_NOT_REVEALED',
        message: 'Contact details are not currently available for this action',
      });
    case 'retired':
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send({
        action_id: action.action_id,
        action_status: action.action_status,
        revealed: false,
        reveal_blocked_reason: 'retired',
        other_actor: { item: normalizeDates(outcome.item) },
      });
    case 'masked':
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send({
        action_id: action.action_id,
        action_status: action.action_status,
        revealed: false,
        reveal_blocked_reason: outcome.reason,
        other_actor: { item: normalizeDates(outcome.item) },
      });
    case 'revealed':
      // This route answers even when the audit row cannot be written;
      // `GET /actions/{id}?reveal=contact` refuses instead.
      if (outcome.audit) {
        try {
          await db.insert(pii_reveal_audit).values(outcome.audit);
        } catch (err) {
          request.log.error(
            { err, action_id, viewer_user_id: userId, revealed_item_id: outcome.audit.revealedItemId },
            'Failed to write pii_reveal_audit row'
          );
        }
      }
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send({
        action_id: action.action_id,
        action_status: action.action_status,
        revealed: true,
        other_actor: { item: normalizeDates(outcome.item) },
      });
  }
};

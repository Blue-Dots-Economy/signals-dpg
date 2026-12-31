import { eq } from 'drizzle-orm';
import z, {
  ActionContactDetailsParamsSchema,
  ActionContactDetailsResponseSchema,
  getInteractionPiiRevealStatuses,
  interactionInputOf,
} from '@dpg/schemas';
import { item_actions } from '@dpg/database';
import { type FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import { pii_reveal_audit } from '@api/db/postgres/schema';
import { getCurrentApiBaseUrl, signalsSearchConfig } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import { fetchLocalItems } from '@/utils/item_fetch_runtime';
import { fetchLocalItemSnapshot } from '@/utils/action_event_runtime';
import { copyRowInteraction, exchangePeerOf } from '@/services/actions/exchange_peer';
import { storedContact } from '@/services/actions/exchange_contact';
import { storedActionLookup } from '@/services/actions/exchange_lookup';
import { CANONICAL, resolveNameFallbackField, type DomainConfigForName } from '@/utils/contact_fields';

type Params = z.infer<typeof ActionContactDetailsParamsSchema>;

type Req = FastifyRequest<{ Params: Params }>;

export const get_action_contact_details: FastifyPluginAsyncZod = async (fastify) => {
  fastify.route({
    url: '/:action_id/contact-details',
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

  // The other party is on another exchange: its contact was sent with its
  // answer (or, for the requester, after acceptance) and is stored here.
  const peer = await exchangePeerOf(action);
  if (peer) return replyForExchangeAction(request, reply, action, peer, callerIsSource);

  const other = callerIsSource
    ? {
        network: action.target_item_network,
        domain: action.target_item_domain,
        type: action.target_item_type,
        id: action.target_item_id,
        instance_url: action.target_item_instance_url,
        owner: action.target_item_owner,
      }
    : {
        network: action.source_item_network,
        domain: action.source_item_domain,
        type: action.source_item_type,
        id: action.source_item_id,
        instance_url: action.source_item_instance_url,
        owner: action.source_item_owner,
      };

  if (other.instance_url !== getCurrentApiBaseUrl()) {
    return reply.code(501).send({
      error: 'CROSS_INSTANCE_REVEAL_NOT_SUPPORTED',
      message: 'Cross-instance contact-detail reveal is not yet supported',
    });
  }

  // Masked view of the counterparty first; private state is decrypted only
  // once a reveal is allowed. Retired items are included so the response can
  // say "retired" rather than 404/500.
  const maskedResult = await fetchLocalItems({
    item_id: other.id,
    item_network: other.network,
    item_domain: other.domain,
    item_type: other.type,
    item_instance_url: other.instance_url,
    limit: 1,
    offset: 0,
    includePrivateState: false,
  });

  const [maskedItem] = maskedResult.items;
  if (!maskedItem) {
    return reply.code(404).send({
      error: 'OTHER_ITEM_NOT_FOUND',
      message: 'Other-actor item missing locally despite same instance',
    });
  }

  const normalizeDates = <T extends { created_at: unknown; updated_at: unknown }>(item: T) => ({
    ...item,
    created_at: item.created_at instanceof Date ? item.created_at : new Date(item.created_at as string),
    updated_at: item.updated_at instanceof Date ? item.updated_at : new Date(item.updated_at as string),
  });

  // Counterparty retired: PII is wiped and the connection cancelled. Answer a
  // "retired" state (masked view, revealed:false); must run before the
  // reveal-status gate, since the action is now cancelled.
  if (maskedItem.lifecycle_status === 'retired') {
    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send({
      action_id: action.action_id,
      action_status: action.action_status,
      revealed: false,
      reveal_blocked_reason: 'retired',
      other_actor: { item: normalizeDates(maskedItem) },
    });
  }

  let revealStatuses: readonly string[];
  try {
    const networkConfig = await getNetworkConfigById(action.target_item_network);
    revealStatuses = getInteractionPiiRevealStatuses(networkConfig, {
      actionType: action.action_type,
      fromNetwork: action.source_item_network,
      fromDomain: action.source_item_domain,
      fromItemType: action.source_item_type,
      toNetwork: action.target_item_network,
      toDomain: action.target_item_domain,
      toItemType: action.target_item_type,
    }, storedActionLookup());
  } catch (err) {
    request.log.error({ err, action_id }, 'Failed to resolve interaction for reveal');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to resolve action interaction',
    });
  }

  if (!revealStatuses.includes(action.action_status)) {
    return reply.code(403).send({
      error: 'PII_NOT_REVEALED',
      message: 'Contact details are not currently available for this action',
    });
  }

  // Gate: caller's own item must be live. The target is always local (this is the target side);
  // gating the source is only possible when it is also local.
  const callerItem = callerIsSource
    ? {
        item_network: action.source_item_network,
        item_domain: action.source_item_domain,
        item_type: action.source_item_type,
        item_id: action.source_item_id,
        item_instance_url: action.source_item_instance_url,
      }
    : {
        item_network: action.target_item_network,
        item_domain: action.target_item_domain,
        item_type: action.target_item_type,
        item_id: action.target_item_id,
        item_instance_url: action.target_item_instance_url,
      };

  const callerSnapshot = await fetchLocalItemSnapshot(db, callerItem);
  // A null snapshot (caller item not local) is treated as live — the gate can
  // only apply to a locally-resolvable profile.
  const callerLive = callerSnapshot ? callerSnapshot.lifecycle_status === 'live' : true;

  const revealAllowed = callerLive && maskedItem.lifecycle_status === 'live';
  // Whose profile blocks the reveal: `self` (the viewer's own is not live)
  // takes precedence over `other`, since it is the one the viewer can act on.
  const revealBlockedReason: 'self' | 'other' | undefined = revealAllowed
    ? undefined
    : !callerLive
      ? 'self'
      : 'other';
  let otherItem = maskedItem;

  // Audit only an actual PII reveal — the masked view discloses nothing.
  if (revealAllowed) {
    const revealedResult = await fetchLocalItems({
      item_id: other.id,
      item_network: other.network,
      item_domain: other.domain,
      item_type: other.type,
      item_instance_url: other.instance_url,
      limit: 1,
      offset: 0,
      includePrivateState: true,
    });
    otherItem = revealedResult.items[0] ?? maskedItem;
    try {
      await db.insert(pii_reveal_audit).values({
        actionId: action.action_id,
        viewerUserId: userId,
        revealedItemId: other.id,
        revealedItemOwner: other.owner ?? otherItem.created_by ?? '',
        revealedActionType: action.action_type,
        revealedActionStatusAtView: action.action_status,
      });
    } catch (err) {
      request.log.error(
        { err, action_id, viewer_user_id: userId, revealed_item_id: other.id },
        'Failed to write pii_reveal_audit row'
      );
    }
  }

  reply.header('Cache-Control', 'no-store');
  return reply.code(200).send({
    action_id: action.action_id,
    action_status: action.action_status,
    revealed: revealAllowed,
    reveal_blocked_reason: revealBlockedReason,
    other_actor: {
      item: {
        ...otherItem,
        created_at:
          otherItem.created_at instanceof Date
            ? otherItem.created_at
            : new Date(otherItem.created_at),
        updated_at:
          otherItem.updated_at instanceof Date
            ? otherItem.updated_at
            : new Date(otherItem.updated_at),
      },
    },
  });
};

/**
 * Contact details for an action whose other side is on another exchange (E4):
 * served from the contact stored on its status event, only while the status
 * reveals and the viewer's own profile is live, and audited as a local reveal.
 * The other side's record is answered from this exchange's copy of it, which
 * holds only what that exchange shares, so the profile shows as a local one
 * does: its shared fields before the status reveals, with the contact after.
 */
async function replyForExchangeAction(
  request: Req,
  reply: FastifyReply,
  action: typeof item_actions.$inferSelect,
  peer: string,
  callerIsSource: boolean,
) {
  const userId = request.user.id;
  const actingSide = peer === action.target_item_network;
  let revealStatuses: readonly string[];
  try {
    revealStatuses = actingSide
      ? (await copyRowInteraction(action)).reveals_pii_on_status
      : getInteractionPiiRevealStatuses(
          await getNetworkConfigById(action.target_item_network),
          interactionInputOf(action),
          storedActionLookup(),
        );
  } catch (err) {
    request.log.error({ err, action_id: action.action_id }, 'Failed to resolve interaction for reveal');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to resolve action interaction',
    });
  }
  const copy = await otherSideCopy(request, action, peer, callerIsSource);
  if (!revealStatuses.includes(action.action_status)) {
    if (!copy) {
      return reply.code(403).send({
        error: 'PII_NOT_REVEALED',
        message: 'Contact details are not currently available for this action',
      });
    }
    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send({
      action_id: action.action_id,
      action_status: action.action_status,
      revealed: false,
      exchange: peer,
      other_actor: { item: copy },
    });
  }

  const callerSnapshot = await fetchLocalItemSnapshot(
    db,
    callerIsSource
      ? {
          item_network: action.source_item_network,
          item_domain: action.source_item_domain,
          item_type: action.source_item_type,
          item_id: action.source_item_id,
          item_instance_url: action.source_item_instance_url,
        }
      : {
          item_network: action.target_item_network,
          item_domain: action.target_item_domain,
          item_type: action.target_item_type,
          item_id: action.target_item_id,
          item_instance_url: action.target_item_instance_url,
        },
  );
  const callerLive = callerSnapshot ? callerSnapshot.lifecycle_status === 'live' : true;

  let contact: Awaited<ReturnType<typeof storedContact>> = null;
  try {
    contact = callerLive ? await storedContact(action.action_id) : null;
  } catch (err) {
    request.log.error({ err, action_id: action.action_id }, 'Failed to read the stored exchange contact');
    return reply.code(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to read contact details',
    });
  }

  if (contact) {
    try {
      await db.insert(pii_reveal_audit).values({
        actionId: action.action_id,
        viewerUserId: userId,
        revealedItemId: callerIsSource ? action.target_item_id : action.source_item_id,
        revealedItemOwner: (callerIsSource ? action.target_item_owner : action.source_item_owner) ?? '',
        revealedActionType: action.action_type,
        revealedActionStatusAtView: action.action_status,
      });
    } catch (err) {
      request.log.error(
        { err, action_id: action.action_id, viewer_user_id: userId },
        'Failed to write pii_reveal_audit row',
      );
    }
  }

  reply.header('Cache-Control', 'no-store');
  return reply.code(200).send({
    action_id: action.action_id,
    action_status: action.action_status,
    revealed: contact !== null,
    ...(callerLive ? {} : { reveal_blocked_reason: 'self' as const }),
    exchange: peer,
    other_actor: {
      ...(copy ? { item: contact ? await withContact(request, copy, contact) : copy } : {}),
      ...(contact ? { contact } : {}),
    },
  });
}

/**
 * The copy with the revealed contact in its own fields, as a local reveal shows
 * the private fields in the record: each of name, email and phone goes to the
 * field the domain's `contact_fields` names in this exchange's network (name
 * falls back to the display name field). A value with no field stays in
 * `contact` only.
 */
async function withContact<T extends { item_domain: string; item_type: string; item_state: unknown }>(
  request: Req,
  copy: T,
  contact: NonNullable<Awaited<ReturnType<typeof storedContact>>>,
): Promise<T> {
  try {
    const network = signalsSearchConfig.exchange_network_id;
    if (!network) return copy;
    const config = await getNetworkConfigById(network);
    const domain = config.domains.find((entry) => entry.id === copy.item_domain);
    const fields: Partial<Record<(typeof CANONICAL)[number], string>> = { ...domain?.contact_fields };
    fields.name ??= resolveNameFallbackField(domain as DomainConfigForName | undefined, copy.item_type);
    const state = { ...(copy.item_state as Record<string, unknown>) };
    for (const key of CANONICAL) {
      const field = fields[key];
      const value = contact[key];
      if (field && value) state[field] = value;
    }
    return { ...copy, item_state: state };
  } catch (err) {
    request.log.warn({ err }, 'Failed to place the contact in the copy');
    return copy;
  }
}

/**
 * This exchange's copy of the other side's record, by its id under the other
 * exchange's id, or undefined when none is held (it expired, or this exchange
 * does not copy that record type). The copy carries no private fields.
 */
async function otherSideCopy(
  request: Req,
  action: typeof item_actions.$inferSelect,
  peer: string,
  callerIsSource: boolean,
) {
  const other = callerIsSource
    ? { id: action.target_item_id, domain: action.target_item_domain }
    : { id: action.source_item_id, domain: action.source_item_domain };
  try {
    const { items: found } = await fetchLocalItems({
      item_id: other.id,
      item_network: peer,
      item_domain: other.domain,
      limit: 1,
      offset: 0,
      includePrivateState: false,
    });
    const [item] = found;
    if (!item || item.lifecycle_status !== 'live') return undefined;
    return {
      ...item,
      created_at: item.created_at instanceof Date ? item.created_at : new Date(item.created_at as string),
      updated_at: item.updated_at instanceof Date ? item.updated_at : new Date(item.updated_at as string),
    };
  } catch (err) {
    request.log.warn({ err, action_id: action.action_id }, 'Failed to read the copy of the other side');
    return undefined;
  }
}

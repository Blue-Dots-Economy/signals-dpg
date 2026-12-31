import type { FastifyRequest } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { item_actions, items } from '@dpg/database';
import {
  CreateActionBodySchema,
  getActionInteraction,
  interactionInputOf,
  type ChangeVoiceRequestStatusBody,
  type ConsentAck,
  type CreateVoiceRequestBody,
  type NetworkConfigDocument,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { getCurrentApiBaseUrl } from '@/config';
import { getNetworkConfigById } from '@/network_configs';
import { servedNetworks } from '@/routes/v1/admin/_participant_items';
import type { ActionViewRow } from '@/services/actions/action_view';
import { changeActionStatuses } from '@/services/actions/change_action_status';
import { performActions } from '@/services/actions/perform_actions';
import { mayAnswerWith } from '@/services/actions/status_order';
import { actionStatement, type ActionStage } from '@/services/consent_version';
import { isIdempotencyConflict, saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { isAccountId } from '@/utils/account_id';
import type { BulkItemResult } from '@/utils/bulk_runner';
import { PROFILE_NOT_FOUND, type VoiceRefusal } from '@/utils/voice_answer';
import { AGE_NEEDED, saveCallerDetails, TERMS_NEEDED, type KnownCaller } from './caller_details';
import { partyNeeds, requestNeeds } from './profile_rules';
import { readStanding } from './read_caller';
import { awaitRepeat, keep } from './repeats';
import { findVoiceProfile, type VoiceCaller, type VoiceProfile } from './voice_caller';

export const REQUEST_NOT_FOUND: VoiceRefusal = {
  code: 'ACTION_NOT_FOUND',
  message: 'I could not find that request.',
  next_step: "Read the caller's requests again.",
};

const LISTING_GONE: VoiceRefusal = {
  code: 'ITEM_NOT_FOUND',
  message: 'That listing is not open any more.',
  next_step: 'Search again and offer others.',
};

const OWNER_MUST_FIX: VoiceRefusal = {
  code: 'OWNER_ACTION_NEEDED',
  message: "The profile's owner has to update something first.",
  next_step: 'Say the owner needs to use the app. Do not ask the caller for it.',
};

const NOT_LIVE: VoiceRefusal = {
  code: 'PROFILE_NOT_LIVE',
  message: 'One of the two profiles is not active right now.',
  next_step: "Read the caller's profiles again.",
};

export interface SavedRequest {
  caller: VoiceCaller;
  profile: VoiceProfile;
  action_id: string;
}

/** What stops the caller, as a refusal. What only the owner can fix comes first, so the caller is not asked in vain. */
async function standInTheWay(
  caller: KnownCaller,
  profile: VoiceProfile,
  needsOf: typeof requestNeeds,
): Promise<VoiceRefusal | null> {
  const needs = needsOf(await getNetworkConfigById(profile.item_network), profile, await readStanding(caller, profile));
  if (needs.includes('OWNER_ACTION_NEEDED')) return OWNER_MUST_FIX;
  if (needs.includes('AGE_REQUIRED')) return AGE_NEEDED;
  if (needs.includes('CONSENT_REQUIRED')) return TERMS_NEEDED;
  if (!needs.includes('PROFILE_NOT_LIVE')) return null;
  return {
    code: 'PROFILE_NOT_LIVE',
    message: `This profile is ${profile.lifecycle_status} right now.`,
    next_step: profile.lifecycle_status === 'paused' ? 'Offer to unpause it.' : 'Offer to complete the profile.',
  };
}

/** The caller's agreement to share contact details, or a refusal that holds the statement to read to them. */
async function contactSharing(
  agreed: boolean | undefined,
  statementOf: { network: string; actionType: string; stage: ActionStage; counterpartyDomain: string },
): Promise<ConsentAck | VoiceRefusal> {
  const statement = await actionStatement(statementOf);
  if (statement === null) {
    throw new Error(`no ${statementOf.stage} statement is configured for ${statementOf.actionType}`);
  }
  if (agreed) return { acknowledged: true, version: statement.version };
  return {
    code: 'CONTACT_SHARING_REQUIRED',
    message: `Please confirm: ${statement.text}`,
    next_step: 'Read this to the caller. Only if they agree, send it again with share_contact true.',
  };
}

/** Starts a request from one of the caller's profiles to a listing. */
export async function createVoiceRequest(
  request: FastifyRequest,
  caller: VoiceCaller,
  body: CreateVoiceRequestBody,
  repeat: IdempotencyScope,
): Promise<SavedRequest | VoiceRefusal> {
  const profile = await findVoiceProfile(caller, body.item_id);
  if (profile === null) return PROFILE_NOT_FOUND;
  const known = await saveCallerDetails(request, caller, body.caller ?? {}, {
    network: profile.item_network,
    domain: profile.item_domain,
  });
  if ('code' in known) return known;
  const blocked = await standInTheWay(known, profile, requestNeeds);
  if (blocked) return blocked;

  const listing = await findListing(body.listing_id);
  if (listing === null) return LISTING_GONE;
  const kind = chooseAction(await getNetworkConfigById(listing.item_network), profile, listing, body.action_type);
  if ('code' in kind) return kind;
  const consent =
    kind.interaction.reveals_pii_on_status.length === 0
      ? undefined
      : await contactSharing(body.share_contact, {
          network: profile.item_network,
          actionType: kind.action_type,
          stage: 'initiate',
          counterpartyDomain: listing.item_domain,
        });
  if (consent && 'code' in consent) return consent;

  const { item_network, item_domain, item_type, item_id } = profile;
  const outcome = await performActions(
    [
      {
        action_type: kind.action_type,
        source_item: { item_network, item_domain, item_type, item_id },
        target_item: { ...listing, item_instance_url: getCurrentApiBaseUrl() },
        requirements_snapshot: body.details,
        consent,
      },
    ],
    {
      bodySchema: CreateActionBodySchema,
      resolveActor: async () => ({
        ok: true,
        effective_user_id: profile.owner_id,
        audit: { performed_by_org_id: null, performed_by_coordinator_id: null, performed_by_service_user_id: null },
      }),
      channel: 'external',
      log: request.log,
      actor: `account:${known.account_id}`,
      voiceClientId: request.voice_client_id,
    },
  );
  const [result] = outcome.results ?? [];
  if (result?.status === 'success') {
    const saved = { caller: known, profile, action_id: result.action_id };
    // The request exists by now, so a failure to remember it is not an error to the caller.
    await saveResponse(db, repeat, 200, keep(result.action_id)).catch((err: unknown) => {
      if (!isIdempotencyConflict(err)) request.log.error({ err }, 'a voice request could not be remembered');
    });
    request.log.info({ action_id: result.action_id, relation: profile.relation }, 'request started by voice');
    return saved;
  }
  if (result?.error === 'ACTION_LIMIT_REACHED') {
    // The same request sent twice at once: the other one made it.
    const twin = await awaitRepeat(repeat);
    if (twin !== null) return { caller: known, profile, action_id: twin };
  }
  return requestRefusal(result);
}

type Listing = Pick<typeof items.$inferSelect, 'item_network' | 'item_domain' | 'item_type' | 'item_id'>;

async function findListing(itemId: string): Promise<Listing | null> {
  const [listing] = await db
    .select({
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      item_id: items.item_id,
    })
    .from(items)
    .where(
      and(inArray(items.item_network, servedNetworks()), eq(items.item_id, itemId), eq(items.lifecycle_status, 'live')),
    )
    .limit(1);
  return listing ?? null;
}

type Interaction = ReturnType<typeof getActionInteraction>;

/** The kind of request meant, or a refusal that lists the ones this profile can send to this listing. */
function chooseAction(
  config: NetworkConfigDocument,
  profile: VoiceProfile,
  listing: Listing,
  asked: string | undefined,
): { action_type: string; interaction: Interaction } | VoiceRefusal {
  const allowed = Object.entries(config.actions).flatMap(([action_type, { interactions }]) => {
    const interaction = interactions.find(
      (i) =>
        (i.from_network ?? config.id) === profile.item_network &&
        i.from_domain === profile.item_domain &&
        (i.from_items.length === 0 || i.from_items.includes(profile.item_type)) &&
        (i.to_network ?? config.id) === listing.item_network &&
        i.to_domain === listing.item_domain &&
        (i.to_items.length === 0 || i.to_items.includes(listing.item_type)),
    );
    return interaction ? [{ action_type, interaction }] : [];
  });
  const fitting = allowed.filter((kind) => asked === undefined || kind.action_type === asked);
  const [only] = fitting;
  if (only && fitting.length === 1) return only;
  if (allowed.length === 0) {
    return {
      code: 'INVALID_INPUT',
      message: 'This profile cannot send a request to that listing.',
      next_step: 'Search again for this profile and offer others.',
    };
  }
  return {
    code: 'INVALID_INPUT',
    message: 'I need to know which kind of request you mean.',
    next_step: `Send one of these as action_type: ${allowed.map((kind) => kind.action_type).join(', ')}`,
  };
}

/** Accepts, rejects or withdraws a request on one of the caller's profiles. */
export async function changeVoiceRequestStatus(
  request: FastifyRequest,
  caller: VoiceCaller,
  actionId: string,
  body: ChangeVoiceRequestStatusBody,
): Promise<SavedRequest | VoiceRefusal> {
  const row = await readRequestRow(actionId);
  if (row === null) return REQUEST_NOT_FOUND;
  const [sender, receiver] = await Promise.all([
    findVoiceProfile(caller, row.source_item_id),
    findVoiceProfile(caller, row.target_item_id),
  ]);
  const withdraws = body.status === 'cancelled';
  const profile = withdraws ? sender : receiver;
  const own = profile ?? sender ?? receiver;
  if (own === null) return REQUEST_NOT_FOUND;

  const known = await saveCallerDetails(request, caller, body.caller ?? {}, {
    network: own.item_network,
    domain: own.item_domain,
  });
  if ('code' in known) return known;
  if (profile === null) {
    return {
      code: 'INVALID_STATUS_TRANSITION',
      message: withdraws
        ? 'Only the person who sent this request can withdraw it.'
        : 'Only the person who received this request can answer it.',
    };
  }
  const done = { caller: known, profile, action_id: actionId };
  if (row.action_status === body.status) return done;

  const blocked = await standInTheWay(known, profile, withdraws ? partyNeeds : requestNeeds);
  if (blocked) return blocked;
  const interaction = getActionInteraction(await getNetworkConfigById(row.target_item_network), interactionInputOf(row));
  if (!withdraws && !mayAnswerWith(interaction, row.action_status, body.status)) return cannotChange(row.action_status);
  const consent =
    withdraws || !interaction.reveals_pii_on_status.includes(body.status)
      ? undefined
      : await contactSharing(body.share_contact, {
          network: row.target_item_network,
          actionType: row.action_type,
          stage: 'accept',
          counterpartyDomain: row.source_item_domain,
        });
  if (consent && 'code' in consent) return consent;

  const actor = `account:${known.account_id}`;
  const outcome = await changeActionStatuses([{ action_id: actionId, action_status: body.status, consent }], {
    resolveParty: async () => ({ ok: true, userId: profile.owner_id }),
    channel: 'external',
    actor,
    consentContext: { actor, channel: 'voice', voiceClientId: request.voice_client_id },
    log: request.log,
  });
  const [result] = outcome.results ?? [];
  if (result?.status === 'success') {
    request.log.info({ action_id: actionId, status: body.status, relation: profile.relation }, 'request changed by voice');
    return done;
  }
  if (result && CHANGED_MEANWHILE.has(result.error)) {
    const now = await readRequestRow(actionId);
    if (now === null) return REQUEST_NOT_FOUND;
    return now.action_status === body.status ? done : cannotChange(now.action_status);
  }
  return requestRefusal(result);
}

const CHANGED_MEANWHILE = new Set([
  'ACTION_CONFLICT',
  'ACTION_CANCELLED',
  'RECEIVER_ALREADY_ACTED',
  'INVALID_STATUS_TRANSITION',
  'ACTION_STATUS_UNKNOWN',
]);

const cannotChange = (status: string): VoiceRefusal => ({
  code: 'INVALID_STATUS_TRANSITION',
  message: `This request is ${status} now, so that cannot be done.`,
});

export async function readRequestRow(actionId: string): Promise<ActionViewRow | null> {
  if (!isAccountId(actionId)) return null;
  const [row] = await db
    .select()
    .from(item_actions)
    .where(and(inArray(item_actions.partition_network, servedNetworks()), eq(item_actions.action_id, actionId)))
    .limit(1);
  return row ?? null;
}

/** What the request rules refused, for the bot. Anything else is a fault and is thrown. */
function requestRefusal(result: BulkItemResult<unknown> | undefined): VoiceRefusal {
  if (result?.status !== 'error') throw new Error('a voice request had no result');
  switch (result.error) {
    case 'ACTION_LIMIT_REACHED':
      return {
        code: result.error,
        message: 'There is already an open request between these two.',
        next_step: 'Tell the caller it is in progress and offer other matches.',
      };
    case 'SELF_ACTION_NOT_ALLOWED':
      return { code: result.error, message: 'You cannot send a request to your own listing.' };
    case 'INVALID_ACTION_REQUEST': {
      const fields = Object.entries(result.fields ?? {});
      return {
        code: 'INVALID_INPUT',
        message: 'Some of the request details are missing or not right.',
        next_step:
          fields.length > 0
            ? `Ask again for: ${fields.map(([field, problem]) => `${field} (${problem})`).join(', ')}`
            : result.message,
      };
    }
    case 'TARGET_ITEM_NOT_FOUND':
      return LISTING_GONE;
    case 'PROFILE_NOT_LIVE':
      return NOT_LIVE;
    case 'CONSENT_REQUIRED':
      return TERMS_NEEDED;
    default:
      throw new Error(`a voice request failed: ${result.error} ${result.message}`);
  }
}

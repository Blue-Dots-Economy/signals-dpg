import type { FastifyRequest } from 'fastify';
import type {
  ChangeVoiceProfileStatusBody,
  CreateVoiceProfileBody,
  NetworkConfigDocument,
  UpdateVoiceProfileBody,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { getNetworkConfigById } from '@/network_configs';
import { createProfile, selfCreateNeedsConsent, type ProfileCreateBody } from '@/routes/v1/item/_item_create';
import { withdrawnConsentRefusal } from '@/services/consent/account_consent_gate';
import { requestLedgerContext } from '@/services/consent/request_ledger';
import { resolveConsentVersion } from '@/services/consent_version';
import type { IdempotencyScope } from '@/services/idempotency';
import { ItemServiceError, LIVE_LIMIT_UNPAUSE_MESSAGE, liveLimitMessage } from '@/services/item_service';
import {
  changeItemLifecycle,
  LIFECYCLE_REFUSAL_MESSAGES,
  type LifecycleRefusal,
} from '@/services/items/change_lifecycle';
import { updateItem } from '@/services/items/update_item';
import { recordParticipantConsent } from '@/services/participant_consent';
import { requestActor } from '@/utils/audit_actor';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { publishItemEvent } from '@/utils/publish_item_event';
import { PROFILE_NOT_FOUND, type VoiceRefusal } from '@/utils/voice_answer';
import {
  AGE_NEEDED,
  asCompliance,
  needsAge,
  needsTerms,
  saveCallerDetails,
  TERMS_NEEDED,
  type KnownCaller,
} from './caller_details';
import { withoutContactFields } from './profile_details';
import { keep } from './repeats';
import type { ListingKind } from './search_listings';
import { findVoiceProfile, type VoiceCaller, type VoiceProfile } from './voice_caller';

const PROFILE_CONSENT_NEEDED: VoiceRefusal = {
  code: 'CONSENT_REQUIRED',
  message: 'I need your permission to share this profile first.',
  next_step: 'Ask for it, then send it again with profile_creation in caller.consents.',
};

const OWNER_NEEDED: VoiceRefusal = {
  code: 'OWNER_ACTION_NEEDED',
  message: "Only the profile's owner can do that.",
  next_step: 'Say the owner needs to do it, in the app or by calling themselves.',
};

const CONTACT_IN_APP: VoiceRefusal = {
  code: 'APP_ONLY',
  message: 'Phone numbers and email addresses can only be changed in the app.',
  next_step: 'Point them to the app. Any other change can be sent again without the phone or email.',
};

export interface SavedProfile {
  caller: KnownCaller;
  item_id: string;
  message?: string;
}

/** Creates a profile for the person on the call, who becomes its owner. */
export async function createVoiceProfile(
  request: FastifyRequest,
  caller: VoiceCaller,
  kind: ListingKind,
  body: CreateVoiceProfileBody,
  repeat: IdempotencyScope,
): Promise<SavedProfile | VoiceRefusal> {
  const { network, domain, item_type } = kind;
  const known = await saveCallerDetails(request, caller, body.caller ?? {}, kind);
  if ('code' in known) return known;
  if (await needsAge(known.account_id, network, domain)) return AGE_NEEDED;
  if (await needsTerms(known.account_id, network)) return TERMS_NEEDED;

  const profile: ProfileCreateBody = {
    item_network: network,
    item_domain: domain,
    item_type,
    item_state: withCallersPhone(await getNetworkConfigById(network), kind, body.details, caller.phone),
  };
  const consent = body.caller?.consents?.includes('profile_creation') ? await profileConsent(network) : undefined;
  if (!consent && (await selfCreateNeedsConsent(profile))) return PROFILE_CONSENT_NEEDED;

  const outcome = await createProfile(request, {
    body: { ...profile, consent },
    ownerId: known.account_id,
    consentUserId: known.account_id,
    consent: { kind: 'participant', channel: 'voice' },
    idemScope: repeat,
    response: async (_tx, created) => keep(created.itemId),
  });
  if (outcome.ok) return { caller: known, item_id: outcome.created.itemId, ...liveLimitMessage(outcome.created) };
  if (outcome.reason === 'partition_failed') throw new Error('storage for a voice profile could not be prepared');
  return itemRefusal(outcome.err);
}

async function profileConsent(network: string): Promise<ProfileCreateBody['consent']> {
  const version = await resolveConsentVersion({ network, category: 'profile_creation' });
  return version === null ? undefined : { category: 'profile_creation', version };
}

/** As the app's form does, a new profile starts with its owner's number where the domain keeps the phone. */
function withCallersPhone(
  config: NetworkConfigDocument,
  kind: ListingKind,
  details: Record<string, unknown>,
  phone: string,
): Record<string, unknown> {
  const domain = config.domains.find((d) => d.id === kind.domain);
  const field = (domain?.named_contacts?.[0] ?? domain?.contact_fields)?.phone;
  return field === undefined || details[field] != null ? details : { ...details, [field]: phone };
}

/** Changes the fields that were sent, and records what the caller said about themselves. */
export async function updateVoiceProfile(
  request: FastifyRequest,
  caller: VoiceCaller,
  profile: VoiceProfile,
  body: UpdateVoiceProfileBody,
): Promise<{ message?: string } | VoiceRefusal> {
  const { item_id, item_network: network, item_domain: domain, item_type, owner_id } = profile;
  if (body.caller) {
    const known = await saveCallerDetails(request, caller, body.caller, { network, domain });
    if ('code' in known) return known;
  }
  if (profile.relation !== 'owner') return OWNER_NEEDED;
  if (await withdrawnConsentRefusal(owner_id, network)) return TERMS_NEEDED;

  let blockedByLiveLimit = false;
  if (body.caller?.consents?.includes('profile_creation')) {
    if (await needsTerms(owner_id, network)) return TERMS_NEEDED;
    const recorded = await db.transaction((tx) =>
      recordParticipantConsent(tx, {
        compliance: asCompliance(['profile_creation']),
        userId: owner_id,
        itemId: item_id,
        network,
        brand: null,
        channel: 'voice',
        acceptedAt: new Date(),
        actor: requestActor(request),
        ledger: requestLedgerContext(request),
      }),
    );
    blockedByLiveLimit = recorded.blockedByLiveLimit;
    if (recorded.promoted) {
      await publishItemEvent({ item_network: network, item_domain: domain, item_type, item_id, op: 'upsert' }, request.log);
      await invalidateItemFetchCache(network, domain).catch((err) =>
        request.log.warn({ err }, 'cache invalidation after voice consent failed'),
      );
    }
  }

  const details = body.details ?? {};
  if (Object.keys(details).length === 0) return liveLimitMessage({ blockedByLiveLimit });
  const allowed = withoutContactFields(await getNetworkConfigById(network), domain, details);
  if (Object.keys(allowed).length < Object.keys(details).length) return CONTACT_IN_APP;
  try {
    return liveLimitMessage(
      await updateItem({
        itemId: item_id,
        ownerId: owner_id,
        isAdmin: false,
        body: { item_state: details },
        actor: requestActor(request),
        log: request.log,
      }),
    );
  } catch (err) {
    return itemRefusal(err);
  }
}

/** Pauses or unpauses a profile. Setting the status it already has changes nothing. */
export async function changeVoiceProfileStatus(
  request: FastifyRequest,
  caller: VoiceCaller,
  profile: VoiceProfile,
  action: ChangeVoiceProfileStatusBody['status'],
): Promise<VoiceRefusal | null> {
  const wanted = action === 'pause' ? 'paused' : 'live';
  if (profile.lifecycle_status === wanted) return null;
  const result = await changeItemLifecycle({
    item_id: profile.item_id,
    action,
    actor: requestActor(request),
    mayChange: (createdBy) => createdBy === profile.owner_id,
    log: request.log,
  });
  if ('lifecycle_status' in result) {
    request.log.info({ item_id: profile.item_id, action, relation: profile.relation }, 'profile status changed by voice');
    return null;
  }
  if ('invalidAction' in result) {
    // The same change sent twice at once: the second finds it already made.
    const now = await findVoiceProfile(caller, profile.item_id);
    if (now === null) return PROFILE_NOT_FOUND;
    if (now.lifecycle_status === wanted) return null;
    return statusRefusal(result.invalidAction, now.lifecycle_status);
  }
  return lifecycleRefusal(result, profile);
}

function statusRefusal(code: keyof typeof LIFECYCLE_REFUSAL_MESSAGES, status: string): VoiceRefusal {
  if (code === 'PAUSE_NOT_ENABLED') return { code, message: 'Profiles cannot be paused here.' };
  return {
    code: 'INVALID_TRANSITION',
    message: `This profile is ${status} now, so that cannot be done.`,
    ...(status === 'draft' && { next_step: 'Offer to complete the profile.' }),
  };
}

function lifecycleRefusal(
  result: Exclude<LifecycleRefusal, { invalidAction: unknown }>,
  profile: VoiceProfile,
): VoiceRefusal {
  if ('consentWithdrawn' in result) {
    if (profile.relation !== 'owner') return OWNER_NEEDED;
    const needed = result.consentWithdrawn === 'profile' ? PROFILE_CONSENT_NEEDED : TERMS_NEEDED;
    return { ...needed, next_step: `${needed.next_step} Send it to the change route, then unpause again.` };
  }
  if ('liveLimitReached' in result) return { code: 'PROFILE_LIMIT_REACHED', message: LIVE_LIMIT_UNPAUSE_MESSAGE };
  // Gone or handed over since the check; a minor's profile never gets here.
  return PROFILE_NOT_FOUND;
}

/** What the item rules refused, for the bot. Anything else is a fault and is thrown. */
function itemRefusal(err: unknown): VoiceRefusal {
  if (!(err instanceof ItemServiceError) || err.statusCode >= 500) throw err;
  if (err.errorCode === 'ITEM_NOT_FOUND_OR_FORBIDDEN' || err.errorCode === 'ITEM_RETIRED') return PROFILE_NOT_FOUND;
  if (err.errorCode !== 'INVALID_ITEM_STATE') return { code: err.errorCode, message: err.message };
  const fields = Object.entries(err.details?.fields ?? {});
  return {
    code: 'INVALID_INPUT',
    message: 'Some of the profile details are not right.',
    next_step:
      fields.length > 0
        ? `Ask again for: ${fields.map(([field, problem]) => `${field} (${problem})`).join(', ')}`
        : err.message,
  };
}

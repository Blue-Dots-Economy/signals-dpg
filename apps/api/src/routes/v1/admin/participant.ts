import type {
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { ensureItemPartition, items } from '@dpg/database';
import { create_profile_item } from '@/lib/profile_item';
import { updateItemInternal, liveLimitMessage } from '@/services/item_service';
import {
  publishItemEvent,
  publishItemEvents,
  type ItemEventKey,
} from '@/utils/publish_item_event';
import { requestLedgerContext } from '@/services/consent/request_ledger';
import { requestActor } from '@/utils/audit_actor';
import { sendProblem } from '@/utils/problem';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import {
  ProblemOrLegacyResponse,
  UpsertParticipantRequest,
  UpsertParticipantResponse,
  type UpsertParticipantRequest as UpsertBody,
} from '@dpg/schemas';
import { resolve_upsert_action } from './_resolve_upsert_action.js';
import {
  holdsProfileOf,
  participantCaller,
  participantReach,
  readItemsForUser,
  type ParticipantCaller,
} from './_participant_items.js';
import { isOnboardingAccount } from '@/services/accounts/onboarding_reach';
import { checkProfileReach, COORDINATOR_REQUIRED, custodianOfNewProfile, type Custodian } from '@/services/authz/profile_reach';
import {
  acceptsUserLevelConsent,
  recordParticipantConsent,
  promoteEligibleDraftsForUser,
} from '@/services/participant_consent';
import { getNetworkConfigById } from '@/network_configs';
import { withdrawnConsentRefusal } from '@/services/consent/account_consent_gate';
import { resolveServicePrincipal } from '@/utils/service_principal';
import { authConfig } from '@/config';
import { guardianConsentRequired, isMinor } from '@/services/minor';
import { isMinorProfile } from '@/services/minor_profile';
import { updateAccount, type AccountRow } from '@/services/accounts/account_store';
import {
  DOMAIN_REQUIRED_FOR_DEFAULT,
  IDENTITY_MISMATCH,
  matchAccountByContact,
  notifyAggregatorInit,
  resolveOnboardingOwner,
  signUpAndOnboardUser,
  writeExistingAccountState,
  type OnboardingFields,
} from '@/services/accounts/onboard_account';
import { parseKnownPhone, parseMobilePhone } from '@/services/phone';
import type { AddedContactLink } from '@/services/items/profile_contacts';
import { notifyAddedContacts } from '@/notifications/notify_added_contacts';
import { createNamedContactAccounts } from '@/services/items/named_contact_accounts';

export { DOMAIN_REQUIRED_FOR_DEFAULT };

/**
 * POST /api/v1/admin/participant
 *
 * Tier-aware upsert. Dispatches on `resolve_upsert_action`'s verdict, plus a
 * runtime ownership check for the update_item branch.
 *
 * When `item_state` is absent the route enters account_only mode:
 * - new user  → create user (no item), return user_existed:false
 * - existing user → return items, owned_elsewhere:false
 *
 * Aggregators that target a user they did not onboard receive
 * owned_elsewhere:true with an empty items list and no data disclosed.
 */
type UpsertRequest = FastifyRequest<{ Body: UpsertBody }>;

// Callback-style: registering a route is synchronous, so there is nothing to
// await (an async plugin with no await is Sonar S7503).
export const participant: FastifyPluginCallback = (app, _opts, done) => {
  app.route({
    url: '/participant',
    config: { rbac: { capability: 'profiles.onboard' }, voice_allowed: true },
    method: 'POST',
    schema: {
      tags: ['admin'],
      body: UpsertParticipantRequest,
      response: {
        200: UpsertParticipantResponse,
        422: ProblemOrLegacyResponse.describe(
          'A rule failed. `CONSENT_REQUIRED`: the account holder withdrew platform terms or privacy consent on this network; only they can give it again.',
        ),
      },
    },
    handler: participant_handler,
  });
  done();
};

const PERMISSIONS_UNAVAILABLE = {
  status: 503,
  error: 'PERMISSIONS_UNAVAILABLE',
  message: 'Permissions could not be checked; try again shortly.',
};

/** The matched participant account, as found by {@link matchAccountByContact}. */
type ExistingUser = AccountRow;

/** Everything the verdict branches below share; resolved once by the handler. */
type ParticipantCtx = {
  request: UpsertRequest;
  reply: FastifyReply;
  body: UpsertBody;
  email_norm: string | null;
  phone_norm: string | null;
};

/** A rejected request: exactly the reply the caller must send. */
type ParticipantFailure = { status: number; error: string; message: string };

const failureReply = (reply: FastifyReply, f: ParticipantFailure) =>
  reply.code(f.status).send({ error: f.error, message: f.message });

/** `user_terms` / `user_privacy` acceptance, read off the compliance array. */
function userLevelPair(body: UpsertBody) {
  const compliance = body.compliance ?? [];
  const terms = compliance.some((c) => c.key === 'user_terms' && c.value === true);
  const privacy = compliance.some((c) => c.key === 'user_privacy' && c.value === true);
  return { terms, privacy };
}

/** The phone in E.164 form (null when absent), or the 400 for a number that is not valid. */
function normalisePhone(raw: string | null | undefined): {
  phone_norm: string | null;
  failure: ParticipantFailure | null;
} {
  if (!raw) return { phone_norm: null, failure: null };
  const phone = parseKnownPhone(raw);
  if (!phone.ok) {
    return {
      phone_norm: null,
      failure: { status: 400, error: 'INVALID_PHONE', message: phone.error.message },
    };
  }
  return { phone_norm: phone.value, failure: null };
}

/** A new user's phone must be a mobile in one of the deployment's countries. */
function newUserPhoneFailure(
  raw: string | null | undefined,
  existing: ExistingUser | null,
): ParticipantFailure | null {
  if (existing || !raw) return null;
  const phone = parseMobilePhone(raw);
  if (phone.ok) return null;
  return { status: 400, error: 'INVALID_PHONE', message: phone.error.message };
}

/** Identifier presence + consent-payload validation. Null = acceptable. */
function validateParticipantPayload(
  body: UpsertBody,
  email_norm: string | null,
  phone_norm: string | null,
): ParticipantFailure | null {
  // Defensive — schema refine should have caught this.
  if (!email_norm && !phone_norm) {
    return {
      status: 400,
      error: 'MISSING_IDENTIFIER',
      message: 'either email or phone_number is required',
    };
  }
  // Accept-only: any entry sent as false rejects the whole request.
  if ((body.compliance ?? []).some((c) => c.value === false)) {
    return {
      status: 400,
      error: 'CONSENT_DECLINED',
      message: 'consent cannot be declined — omit a key to skip it',
    };
  }
  // user_terms + user_privacy are a both-or-none pair.
  const { terms, privacy } = userLevelPair(body);
  if (terms !== privacy) {
    return {
      status: 400,
      error: 'USER_LEVEL_INCOMPLETE',
      message: 'user_terms and user_privacy must be sent together',
    };
  }
  return null;
}

/**
 * The two age gates. They run only after the ownership verdict, on branches that
 * act on the user: evaluated earlier, a non-owning aggregator could probe another
 * tenant's user (`U18_NOT_ALLOWED` leaks minor status, `AGE_REQUIRED` leaks "no
 * age on file"). They still precede every DB write, so a minor is a true no-op.
 */
async function checkAgeGates(
  ctx: ParticipantCtx,
  effectiveAge: number | null,
): Promise<ParticipantFailure | null> {
  const { body, request } = ctx;

  // A minor is never onboarded via this server-to-server API; no create, update
  // or consent happens. Minors onboard through the portal (guardian OTP flow).
  if (effectiveAge != null && isMinor(effectiveAge)) {
    return {
      status: 400,
      error: 'U18_NOT_ALLOWED',
      message: 'under-18 users cannot be onboarded via this API; use the portal',
    };
  }

  // On guardian-gated domains, recording user consent requires a known age to
  // confirm the user is an adult. An age already on file satisfies it, so a
  // returning adult re-sending the consent pair is not rejected.
  const { terms, privacy } = userLevelPair(body);
  if (terms && privacy && effectiveAge == null) {
    const gate_network = body.network ?? 'blue_dot';
    const gate_domain = body.domain ?? 'seeker';
    let gated = false;
    try {
      gated = guardianConsentRequired(await getNetworkConfigById(gate_network), gate_domain);
    } catch (err) {
      request.log.warn({ err, network: gate_network }, 'network config load failed during age gate check');
    }
    if (gated) {
      return {
        status: 400,
        error: 'AGE_REQUIRED',
        message: 'age is required with consent on this domain',
      };
    }
  }

  return null;
}

/**
 * A custodian that did not onboard the account holds the named profile only: the
 * account's age (which also promotes the person's other drafts) and its
 * user-level consent stay with the onboarding org. Checked before the age gates,
 * so such a custodian learns nothing about the account's age.
 */
function accountLevelWriteFailure(
  ctx: ParticipantCtx,
  existing: ExistingUser,
): ParticipantFailure | null {
  const caller = participantCaller(ctx.request);
  if (
    caller?.org_type === 'aggregator' &&
    !isOnboardingAccount(caller, existing) &&
    (ctx.body.age != null || acceptsUserLevelConsent(ctx.body.compliance))
  ) {
    return {
      status: 403,
      error: 'ACCOUNT_NOT_OWNED_BY_ORG',
      message: 'age and user-level consent can only be set by the organisation that onboarded this person',
    };
  }
  return null;
}

/**
 * Failure mapping shared by the `update_item` and `insert_item` branches. A typed
 * service error (errorCode) is surfaced with its curated message, logged at warn
 * when it is a 4xx; an untyped error is logged at error and answered generically,
 * because a raw DB error's text carries the failed SQL + bound params, i.e. the
 * participant's `item_state` (name/phone/email). Never return it.
 */
function replyItemWriteFailure(
  ctx: ParticipantCtx,
  err: unknown,
  opts: {
    logContext?: Record<string, unknown>;
    logMessage: string;
    fallbackError: string;
    fallbackMessage: string;
  },
) {
  const e = err as {
    statusCode?: number;
    errorCode?: string;
    details?: Record<string, unknown>;
  };
  const isClientError =
    typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500;
  const logger = isClientError ? ctx.request.log.warn : ctx.request.log.error;
  logger.call(ctx.request.log, { err, ...opts.logContext }, opts.logMessage);
  return ctx.reply.code(e.statusCode ?? 500).send({
    // A typed client error's curated extras (e.g. INVALID_ITEM_STATE's per-field
    // `fields`) — never an untyped error's, whose shape is unknown. Spread first
    // so it cannot override the error code or message.
    ...(isClientError && e.errorCode ? e.details : undefined),
    error: e.errorCode ?? opts.fallbackError,
    message: e.errorCode ? (err as Error).message : opts.fallbackMessage,
  });
}

/** Partition setup, shared by the two item-creating branches. Null = ready. */
async function ensurePartitionOrFail(
  ctx: ParticipantCtx,
  network: string,
  domain: string,
): Promise<ParticipantFailure | null> {
  try {
    await ensureItemPartition(db, network, domain);
    return null;
  } catch (err) {
    ctx.request.log.error(
      { err, network, domain },
      'failed to ensure item partition',
    );
    return {
      status: 500,
      error: 'PARTITION_SETUP_FAILED',
      message: 'failed to prepare storage for item type',
    };
  }
}

/** The 200 shape every existing-user branch returns. */
/** The verified service principal is a voice bot (`VOICE_CLIENT_IDS`). */
async function isVoiceCaller(request: FastifyRequest): Promise<boolean> {
  if (authConfig.voice_client_ids.length === 0) return false;
  const principal = await resolveServicePrincipal(request);
  return principal !== null && authConfig.voice_client_ids.includes(principal);
}

async function existingUserOk(
  ctx: ParticipantCtx,
  user_id: string,
  consent_recorded: number,
  blockedByLiveLimit = false,
  namesProfile = true,
) {
  const { reply } = ctx;
  const itemsList = await readReachedItems(ctx.request, user_id);
  return reply.code(200).send({
    user_id,
    user_existed: true,
    owned_elsewhere: false,
    onboarded_at: null,
    items: itemsList,
    consent_recorded,
    ...liveLimitMessage({ blockedByLiveLimit }, namesProfile),
  });
}


/** The participant's profiles the call reaches; none when reach cannot be read after a write. */
async function readReachedItems(request: UpsertRequest, user_id: string) {
  const reach = await participantReach(participantCaller(request), user_id, request.log);
  return reach === 'unavailable' ? [] : readItemsForUser(user_id, { reach: reach.where });
}

/** Who looks after a profile this call creates; undefined (the inherit rule) for a network service. */
const newProfileCustodian = (caller: ParticipantCaller): Custodian | undefined =>
  caller.org_type === 'aggregator' ? (custodianOfNewProfile(caller) ?? undefined) : undefined;

/** `account_only`, new user: create the account, skip item creation. */
async function handleAccountOnlyNewUser(ctx: ParticipantCtx, caller: ParticipantCaller) {
  const { request, reply, body, email_norm, phone_norm } = ctx;
  let consent_recorded = 0;
  const network = body.network ?? 'blue_dot';
  const now = new Date();

  // `body.domain`, not a `?? 'seeker'` fallback — see resolveOnboardingOwner.
  const owner = resolveOnboardingOwner(caller, network, body.domain, request.log);
  if ('refusal' in owner) {
    return owner.refusal === 'domain'
      ? reply.code(400).send(DOMAIN_REQUIRED_FOR_DEFAULT)
      : failureReply(reply, COORDINATOR_REQUIRED);
  }

  const fields: OnboardingFields = {
    phone_norm,
    age: body.age,
    owner: owner.owner,
    onboarded_by_default: owner.onboarded_by_default,
    channel: body.channel,
    source_id: body.source_id,
    domain: body.domain,
    now,
  };

  const result = await signUpAndOnboardUser({
    email_norm,
    name: body.name,
    fields,
    log: request.log,
    actor: requestActor(request),
    withinTx: async (tx, user_id) => {
      const consent = await recordParticipantConsent(tx, {
        compliance: body.compliance,
        userId: user_id,
        network,
        brand: null,
        channel: body.channel,
        acceptedAt: now,
        actor: requestActor(request),
        ledger: requestLedgerContext(request),
      });
      consent_recorded = consent.recorded;
    },
  });

  if (!result.ok) {
    // `details` spread first so it can never override the error code or message.
    return reply.code(result.statusCode).send({
      ...result.details,
      error: result.error,
      message: result.message,
    });
  }

  notifyAggregatorInit({
    log: request.log,
    actingOrgId: request.acting_org?.org_id ?? null,
    userId: result.user_id,
    network,
    domain: body.domain ?? 'seeker',
  });

  return reply.code(200).send({
    user_id: result.user_id,
    user_existed: false,
    owned_elsewhere: false,
    onboarded_at: now.toISOString(),
    items: [],
    consent_recorded,
    onboarded_by_org_id: owner.owner?.org_id ?? null,
    onboarded_by_default: owner.onboarded_by_default,
  });
}

/**
 * `account_only`, existing user: persist age / record user-level consent, then
 * publish the drafts the new age unblocks.
 */
async function handleAccountOnlyExistingUser(ctx: ParticipantCtx, existing: ExistingUser) {
  const { request, reply, body } = ctx;
  let written: Awaited<ReturnType<typeof writeExistingAccountState>>;
  try {
    written = await writeExistingAccountState({
      account: existing,
      age: body.age,
      compliance: body.compliance,
      network: body.network ?? 'blue_dot',
      channel: body.channel,
      actor: requestActor(request),
      ledger: requestLedgerContext(request),
    });
  } catch (err) {
    // Never surface the raw error message: a DB error's text can include the
    // failed SQL + bound params. Log the full error, return a curated code.
    request.log.error(
      { err },
      'participant existing-user consent/age update failed',
    );
    return reply.code(500).send({
      error: 'CONSENT_WRITE_FAILED',
      message: 'failed to record consent',
    });
  }

  // Published after the transaction, never inside it: an event published
  // pre-commit lets the worker index the row before the promotion is visible.
  await publishItemEvents(written.promotedDrafts, 'upsert', request.log);

  return existingUserOk(ctx, existing.id, written.consent_recorded, written.blockedByLiveLimit, false);
}

/** `update_item`: update the named item, record consent, publish. */
async function handleUpdateItem(
  ctx: ParticipantCtx,
  existing: ExistingUser,
  item_id: string,
) {
  const { request, reply, body } = ctx;
  let consent_recorded = 0;
  let promotedDrafts: ItemEventKey[] = [];

  // Runtime ownership check, ahead of updateItemInternal so a mismatch is
  // 403 ITEM_NOT_OWNED_BY_USER rather than 404. An aggregator must also be the
  // profile's custodian. The event key comes from the row, not the body:
  // body.network / domain / item_type are optional and need not describe this item.
  const [ownerRow] = await db
    .select({
      created_by: items.created_by,
      custodian_org_id: items.custodian_org_id,
      custodian_coordinator_id: items.custodian_coordinator_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      subject_birth_year: items.subject_birth_year,
    })
    .from(items)
    .where(eq(items.item_id, item_id))
    .limit(1);
  const caller = participantCaller(request);
  const custody =
    ownerRow && caller?.org_type === 'aggregator' ? await checkProfileReach(caller, ownerRow, request.log) : 'ok';
  if (custody === 'unavailable') return failureReply(reply, PERMISSIONS_UNAVAILABLE);
  if (ownerRow?.created_by !== existing.id || custody === 'not_found') {
    return reply.code(403).send({
      error: 'ITEM_NOT_OWNED_BY_USER',
      message: 'item_id does not belong to the resolved user',
    });
  }
  // A minor's profile (#1095) is managed only by its guardian in the app.
  if (isMinorProfile(ownerRow)) {
    return reply.code(400).send({
      error: 'U18_NOT_ALLOWED',
      message: "A minor's profile is managed by their parent or guardian in the app",
    });
  }
  const namedItem: ItemEventKey = {
    item_network: ownerRow.item_network,
    item_domain: ownerRow.item_domain,
    item_type: ownerRow.item_type,
    item_id,
  };

  const hasItemState = Boolean(
    body.item_state && Object.keys(body.item_state).length > 0,
  );
  // Coordinates the caller resolved itself. Empty is treated as absent, to
  // match `resolveLocationUpdate`, which only lets a NON-empty array win over
  // re-geocoding the address text.
  const hasItemLocations = Boolean(body.item_locations?.length);
  let itemWritten = false;
  let itemPromoted = false;
  let blockedByLiveLimit = false;
  let contactsAdded: AddedContactLink[] = [];
  try {
    await db.transaction(async (tx) => {
      // Age first, as insert_item does: the user row, then the owner lock the
      // profile write takes. One order on both paths, so they cannot deadlock.
      if (body.age != null) {
        await updateAccount(existing.id, { age: body.age }, requestActor(request), tx);
      }
      // Coordinates alone are a valid update: a caller re-sending a profile's
      // exact point (e.g. the address was re-picked from an autocomplete) need
      // not re-send the whole item_state to have it stored.
      if (hasItemState || hasItemLocations) {
        const updated = await updateItemInternal(
          tx,
          item_id,
          existing.id,
          true, // isAdmin — ownership already verified above
          {
            ...(hasItemState ? { item_state: body.item_state } : {}),
            ...(hasItemLocations ? { item_locations: body.item_locations } : {}),
          },
          { actor: requestActor(request), log: request.log },
        );
        itemWritten = true;
        blockedByLiveLimit = updated.blockedByLiveLimit;
        contactsAdded = updated.contactsAdded;
      }
      if (body.source_id) {
        await tx
          .update(items)
          .set({ source_id: body.source_id, updated_at: sql`now()`, updated_by: requestActor(request), version: sql`${items.version} + 1` })
          .where(
            and(
              eq(items.item_network, namedItem.item_network),
              eq(items.item_domain, namedItem.item_domain),
              eq(items.item_type, namedItem.item_type),
              eq(items.item_id, item_id),
            ),
          );
      }
      const consent = await recordParticipantConsent(tx, {
        compliance: body.compliance,
        userId: existing.id,
        itemId: item_id,
        network: body.network ?? 'blue_dot',
        brand: null,
        channel: body.channel,
        acceptedAt: new Date(),
        actor: requestActor(request),
        ledger: requestLedgerContext(request),
      });
      consent_recorded = consent.recorded;
      // A consent-only activation sends no fields, and recordParticipantConsent
      // promotes the named item draft → live itself. Its `promoted` flag is the
      // only signal for that (promoteEligibleDraftsForUser no longer sees a
      // draft), and without it item_search would keep the profile as `draft`.
      itemPromoted = consent.promoted;
      blockedByLiveLimit ||= consent.blockedByLiveLimit;
      if (body.age != null) {
        const sweep = await promoteEligibleDraftsForUser(tx, existing.id, requestActor(request));
        promotedDrafts = sweep.promoted;
        // The message names this profile, so only its own outcome counts.
        blockedByLiveLimit ||= sweep.blockedItemIds.includes(item_id);
      }
    });
  } catch (err) {
    return replyItemWriteFailure(ctx, err, {
      logContext: { item_id },
      logMessage: 'updateItemInternal failed',
      fallbackError: 'UPDATE_FAILED',
      fallbackMessage: 'item update failed',
    });
  }

  // The named item when it was written or promoted, plus any other draft the age
  // write promoted. publishItemEvents de-duplicates the overlap.
  await publishItemEvents(
    itemWritten || itemPromoted ? [namedItem, ...promotedDrafts] : promotedDrafts,
    'upsert',
    request.log,
  );
  if (itemWritten) {
    await invalidateItemFetchCache(namedItem.item_network, namedItem.item_domain).catch(
      (err) => request.log.warn({ err }, 'cache invalidation after participant update failed'),
    );
  }
  const named = { itemId: item_id, network: namedItem.item_network, domain: namedItem.item_domain, contacts: contactsAdded };
  await createNamedContactAccounts(named, request.log);
  notifyAddedContacts(named, request.log);

  return existingUserOk(ctx, existing.id, consent_recorded, blockedByLiveLimit);
}

/** `insert_item`: add another profile to an existing user. */
async function handleInsertItem(ctx: ParticipantCtx, existing: ExistingUser, caller: ParticipantCaller) {
  const { request, reply, body } = ctx;
  let consent_recorded = 0;
  let promotedDrafts: ItemEventKey[] = [];
  const network = body.network ?? 'blue_dot';
  const domain = body.domain ?? 'seeker';
  const item_type = body.item_type ?? 'profile_1.0';

  const partitionFailure = await ensurePartitionOrFail(ctx, network, domain);
  if (partitionFailure) return failureReply(reply, partitionFailure);

  let insertedItemId: string | undefined;
  let blockedByLiveLimit = false;
  let insertedContacts: AddedContactLink[] = [];
  try {
    // Must run inside a transaction: the profile-cap guard takes a
    // transaction-scoped advisory lock, which would release immediately under
    // autocommit and make the cap racy. It also makes the consent write and
    // promotion atomic with the insert.
    await db.transaction(async (tx) => {
      // Persist age before recording consent so promoteItemOnProfileConsent sees
      // the adult age and can flip the new profile live under the guardian gate.
      if (body.age != null) {
        await updateAccount(existing.id, { age: body.age }, requestActor(request), tx);
      }
      const created = await create_profile_item({
        tx,
        user_id: existing.id,
        network,
        domain,
        item_type,
        payload: body.item_state ?? {},
        item_locations: body.item_locations,
        source_id: body.source_id,
        actor: requestActor(request),
        custodian: newProfileCustodian(caller),
        log: request.log,
      });
      const { item_id } = created;
      insertedItemId = item_id;
      blockedByLiveLimit = created.blockedByLiveLimit;
      insertedContacts = created.contactsAdded;
      const consent = await recordParticipantConsent(tx, {
        compliance: body.compliance,
        userId: existing.id,
        itemId: item_id,
        network,
        brand: null,
        channel: body.channel,
        acceptedAt: new Date(),
        actor: requestActor(request),
        ledger: requestLedgerContext(request),
      });
      consent_recorded = consent.recorded;
      blockedByLiveLimit ||= consent.blockedByLiveLimit;
      // A newly-known age can also unblock the user's other consented drafts
      // (age is user-level) — sweep them, mirroring the update_item branch.
      if (body.age != null) {
        const sweep = await promoteEligibleDraftsForUser(tx, existing.id, requestActor(request));
        promotedDrafts = sweep.promoted;
        // The message names the inserted profile, so only its own outcome counts.
        blockedByLiveLimit ||= sweep.blockedItemIds.includes(item_id);
      }
    });
  } catch (err) {
    return replyItemWriteFailure(ctx, err, {
      logMessage: 'insert_item failed',
      fallbackError: 'INSERT_ITEM_FAILED',
      fallbackMessage: 'item insert failed',
    });
  }

  // The inserted item, plus any other draft the age write promoted.
  await publishItemEvents(
    [
      { item_network: network, item_domain: domain, item_type, item_id: insertedItemId! },
      ...promotedDrafts,
    ],
    'upsert',
    request.log,
  );
  if (insertedItemId) {
    const named = { itemId: insertedItemId, network, domain, contacts: insertedContacts };
    await createNamedContactAccounts(named, request.log);
    notifyAddedContacts(named, request.log);
  }

  return existingUserOk(ctx, existing.id, consent_recorded, blockedByLiveLimit);
}

/** `create_new_user`: onboard the account and its first profile together. */
async function handleCreateNewUser(ctx: ParticipantCtx, caller: ParticipantCaller) {
  const { request, reply, body, email_norm, phone_norm } = ctx;
  let consent_recorded = 0;
  const network = body.network ?? 'blue_dot';
  const domain = body.domain ?? 'seeker';
  const item_type = body.item_type ?? 'profile_1.0';

  const partitionFailure = await ensurePartitionOrFail(ctx, network, domain);
  if (partitionFailure) return failureReply(reply, partitionFailure);

  const now = new Date();

  const owner = resolveOnboardingOwner(caller, network, body.domain, request.log);
  if ('refusal' in owner) {
    return owner.refusal === 'domain'
      ? reply.code(400).send(DOMAIN_REQUIRED_FOR_DEFAULT)
      : failureReply(reply, COORDINATOR_REQUIRED);
  }

  const fields: OnboardingFields = {
    phone_norm,
    age: body.age,
    owner: owner.owner,
    onboarded_by_default: owner.onboarded_by_default,
    channel: body.channel,
    source_id: body.source_id,
    domain: body.domain,
    now,
  };

  let onboarded_item_id: string | undefined;
  let onboardedContacts: AddedContactLink[] = [];
  const result = await signUpAndOnboardUser({
    email_norm,
    name: body.name,
    fields,
    log: request.log,
    actor: requestActor(request),
    withinTx: async (tx, user_id) => {
      const { item_id, contactsAdded } = await create_profile_item({
        tx,
        user_id,
        network,
        domain,
        item_type,
        payload: body.item_state ?? {},
        item_locations: body.item_locations,
        source_id: body.source_id,
        actor: requestActor(request),
        custodian: newProfileCustodian(caller),
        log: request.log,
      });
      onboarded_item_id = item_id;
      onboardedContacts = contactsAdded;

      const consent = await recordParticipantConsent(tx, {
        compliance: body.compliance,
        userId: user_id,
        itemId: item_id,
        network,
        brand: null,
        channel: body.channel,
        acceptedAt: now,
        actor: requestActor(request),
        ledger: requestLedgerContext(request),
      });
      consent_recorded = consent.recorded;
    },
  });

  if (!result.ok) {
    // `details` spread first so it can never override the error code or message.
    return reply.code(result.statusCode).send({
      ...result.details,
      error: result.error,
      message: result.message,
    });
  }

  if (onboarded_item_id) {
    await publishItemEvent(
      { item_network: network, item_domain: domain, item_type, item_id: onboarded_item_id, op: 'upsert' },
      request.log,
    );
    const named = { itemId: onboarded_item_id, network, domain, contacts: onboardedContacts };
    await createNamedContactAccounts(named, request.log);
    notifyAddedContacts(named, request.log);
  }

  notifyAggregatorInit({
    log: request.log,
    actingOrgId: request.acting_org?.org_id ?? null,
    userId: result.user_id,
    network,
    domain,
  });

  const itemsList = await readReachedItems(request, result.user_id);
  return reply.code(200).send({
    user_id: result.user_id,
    user_existed: false,
    owned_elsewhere: false,
    onboarded_at: now.toISOString(),
    items: itemsList,
    consent_recorded,
    onboarded_by_org_id: owner.owner?.org_id ?? null,
    onboarded_by_default: owner.onboarded_by_default,
  });
}

/**
 * Validate → resolve the participant → dispatch on the ownership verdict. The
 * order matters: payload validation, then ownership, then the age gates, then
 * any DB write.
 */
export const participant_handler = async (
  request: UpsertRequest,
  reply: FastifyReply,
) => {
  const body = request.body;
  const email_norm = body.email?.trim().toLowerCase() ?? null;
  const { phone_norm, failure: phoneFailure } = normalisePhone(body.phone_number);

  const payloadFailure = phoneFailure ?? validateParticipantPayload(body, email_norm, phone_norm);
  if (payloadFailure) return failureReply(reply, payloadFailure);

  const ctx: ParticipantCtx = { request, reply, body, email_norm, phone_norm };

  const match = await matchAccountByContact(email_norm, phone_norm);
  if (match.kind === 'mismatch') {
    return sendProblem(request, reply, IDENTITY_MISMATCH.status, IDENTITY_MISMATCH.error, IDENTITY_MISMATCH.message);
  }
  const existing = match.account;

  // An aggregator reaches an existing person it onboarded, or, to update one
  // profile, the person whose named profile it is the custodian of. A new
  // profile (no item_id) still needs the onboarding org.
  const caller = participantCaller(request);
  let aggregator_owns_user = false;
  if (caller?.org_type === 'aggregator' && existing) {
    aggregator_owns_user = isOnboardingAccount(caller, existing);
    if (!aggregator_owns_user && body.item_id !== undefined) {
      const reach = await participantReach(caller, existing.id, request.log);
      if (reach === 'unavailable') return failureReply(reply, PERMISSIONS_UNAVAILABLE);
      aggregator_owns_user = await holdsProfileOf(existing.id, reach.where, body.item_id);
    }
  }

  // A create is always an insert: item_state with no item_id creates a new
  // profile every call; item_id updates that item. The per-user profile cap is
  // enforced downstream in createItemInternal.
  const verdict = resolve_upsert_action({
    acting_org: request.acting_org,
    user_exists: Boolean(existing),
    item_id_in_body: body.item_id,
    has_item_state: Boolean(
      body.item_state && Object.keys(body.item_state).length > 0,
    ),
    aggregator_owns_user,
  });

  if (verdict.kind === 'rejected') {
    return reply.code(verdict.status).send({
      error: verdict.error,
      message:
        verdict.error === 'INVALID_ACTING_ORG'
          ? 'acting_org is required for /admin/participant'
          : 'only aggregator or network_service acting orgs are allowed',
    });
  }

  // Unreachable: no acting org is a rejected verdict. Narrows the type.
  if (!caller) return reply.code(403).send({ error: 'INVALID_ACTING_ORG', message: 'acting_org is required' });

  if (verdict.kind === 'aggregator_owned_elsewhere') {
    return reply.code(200).send({
      user_id: existing!.id,
      user_existed: true,
      owned_elsewhere: true,
      onboarded_at: null,
      items: [],
    });
  }

  const creates = verdict.kind === 'insert_item' || !existing;
  if (creates && caller.org_type === 'aggregator' && custodianOfNewProfile(caller) === null) {
    return failureReply(reply, COORDINATOR_REQUIRED);
  }

  // A new user's phone, account-level fields from a non-onboarding custodian,
  // then the age gates (age from this call, else what's on file).
  const gateFailure =
    newUserPhoneFailure(body.phone_number, existing) ??
    (verdict.kind === 'update_item' ? accountLevelWriteFailure(ctx, existing!) : null) ??
    (await checkAgeGates(ctx, body.age ?? existing?.age ?? null));
  if (gateFailure) return failureReply(reply, gateFailure);

  // Spec §2g: after the holder withdrew platform terms or privacy, an org's own
  // write is refused until the holder gives it again. A voice bot's call is the
  // holder speaking on their own number, so it may give it again; that is
  // decided by the verified caller (`VOICE_CLIENT_IDS`), never by the body.
  if (existing && !(await isVoiceCaller(request))) {
    const withdrawn = await withdrawnConsentRefusal(existing.id, body.network ?? 'blue_dot');
    if (withdrawn) return failureReply(reply, withdrawn);
  }

  if (verdict.kind === 'account_only') {
    return existing
      ? handleAccountOnlyExistingUser(ctx, existing)
      : handleAccountOnlyNewUser(ctx, caller);
  }

  if (verdict.kind === 'update_item') {
    return handleUpdateItem(ctx, existing!, verdict.item_id);
  }

  if (verdict.kind === 'insert_item') {
    return handleInsertItem(ctx, existing!, caller);
  }

  return handleCreateNewUser(ctx, caller);
};

export default participant;

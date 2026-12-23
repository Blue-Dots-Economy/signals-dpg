import { type FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import z, {
  CreateItemBodySchema,
} from '@dpg/schemas';
import { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { DrizzleQueryError } from 'drizzle-orm';
import { DatabaseError, ensureItemPartition } from '@dpg/database';
import { consent_record } from '@api/db/postgres/schema';
import { resolveConsentVersion } from '@/services/consent_version';
import { auth_middleware_if_enabled } from '@api/plugins/auth/auth_middleware';
import {
  isServedDomainBinding,
  replyForUnservedDomain,
} from '@/utils/served_domain_guard';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { publishItemEvent } from '@/utils/publish_item_event';
import {
  assertSuppliedLocationsInCountry,
  createItemInternal,
  liveLimitMessage,
  ItemServiceError,
  resolveGoLiveGates,
  type DbOrTx,
} from '@/services/item_service';
import { isIdempotencyConflict, saveResponse, type IdempotencyScope } from '@/services/idempotency';
import { withIdempotencyKey } from '@/services/idempotency_route';
import { IdempotencyHeaders } from '@/services/idempotency_headers';
import { requestActor } from '@/utils/audit_actor';
import { tagUserWithDefaultAggregator } from '@/services/aggregator/default_aggregator';
import { isAccountId } from '@/utils/account_id';
import { resolveLocationsForCreate } from '@/services/geocoding/resolve_locations_for_create';
import { getAccountAge } from '@/services/account_age';
import { isMinorBirthYear } from '@/services/minor_profile';
import { isMinor, guardianConsentRequired } from '@/services/minor';
import { getNetworkConfigById } from '@/network_configs';
import { recordParticipantConsent, type RecordParticipantConsentArgs } from '@/services/participant_consent';

type CreateItemRequest = FastifyRequest<{
  Body: z.infer<typeof CreateItemBodySchema>;
}>;

/** The body fields a profile create reads, shared by `/item/create` and `POST /items`. */
export type ProfileCreateBody = Omit<z.infer<typeof CreateItemBodySchema>, 'created_by'>;

/**
 * Thrown inside the create transaction when the consent row cannot be written,
 * so the item insert rolls back with it (fail-closed — no PII item without a
 * consent record).
 */
export class ConsentWriteError extends Error {}

// Callback-style: registering a route is synchronous, so there is nothing to
// await (an async plugin with no await is Sonar S7503).
export const create_item: FastifyPluginCallbackZod = function (fastify, _opts, done) {
  fastify.route({
    url: '/create',
    config: { rbac: { access: 'signed_in' } },
    method: 'POST',
    preHandler: auth_middleware_if_enabled,
    schema: {
      tags: ['item'],
      headers: IdempotencyHeaders,
      body: CreateItemBodySchema,
      response: {
        201: z.object({
          item_type: z.string(),
          item_id: z.string(),
          // Present only when the live profile limit kept the profile in draft.
          message: z.string().optional(),
        }),
      },
    },
    handler: create_item_handler,
  });
  done();
};

/**
 * Owner-facing create email. Fire-and-forget after commit, lazy-imported to
 * keep the notification chain off this route's static graph. `userId` is the
 * resolved owner on both paths. `lifecycleStatus` picks "you're live" vs
 * "complete your profile", since a 201 can commit a draft. A profile the live
 * limit kept in draft is complete, so neither of those fits: skip it. An
 * aggregator's create sends the onboarding email instead, which still applies.
 */
function notifyCreated(
  request: FastifyRequest,
  userId: string,
  body: ProfileCreateBody,
  created: { itemId: string; blockedByLiveLimit: boolean; lifecycleStatus: string }
) {
  const actingOrgType = request.acting_org?.org_type ?? null;
  if (!created.blockedByLiveLimit || actingOrgType === 'aggregator') {
    void import('@/notifications/notify_item_lifecycle')
      .then(({ dispatchItemLifecycleNotification }) =>
        dispatchItemLifecycleNotification(
          {
            op: 'create',
            ownerId: userId,
            itemId: created.itemId,
            domain: body.item_domain,
            network: body.item_network,
            actingOrgType,
            lifecycleStatus: created.lifecycleStatus,
          },
          request.log,
        ),
      )
      .catch((err) => request.log.warn({ err }, 'item-lifecycle notify (create) failed'));
  }
}

function createdBody(c: { itemType: string; itemId: string; blockedByLiveLimit: boolean }) {
  return { item_type: c.itemType, item_id: c.itemId, ...liveLimitMessage(c) };
}

/** Maps a create-item failure to its HTTP status + error body, logging where appropriate. */
export function mapCreateItemError(
  err: unknown,
  log: FastifyRequest['log'],
  body: unknown,
): { status: number; body: { error: string; message: string } & Record<string, unknown> } {
  if (err instanceof ConsentWriteError) {
    log.error({ err }, 'consent write failed; item creation rolled back (fail-closed)');
    return {
      status: 500,
      body: {
        error: 'CONSENT_WRITE_FAILED',
        message: 'Failed to record consent; the item was not created.',
      },
    };
  }
  if (err instanceof ItemServiceError) {
    // `details` carries a published error shape's extra fields (e.g.
    // PROFILE_LIMIT_REACHED's `limit_type`). Spread first so it cannot override
    // the error code or message.
    return {
      status: err.statusCode,
      body: { ...err.details, error: err.errorCode, message: err.message },
    };
  }
  if (err instanceof DrizzleQueryError && err.cause instanceof DatabaseError) {
    // 23505 = unique_violation (fallback safety), 23503 = foreign_key_violation.
    if (err.cause.code === '23505') {
      return {
        status: 409,
        body: {
          error: 'ITEM_ALREADY_EXISTS',
          message: 'An item with the same type and id already exists',
        },
      };
    }
    if (err.cause.code === '23503') {
      return {
        status: 400,
        body: {
          error: 'INVALID_REFERENCE',
          message:
            'One or more referenced entities do not exist, including the authenticated user',
        },
      };
    }
  }
  log.error({ err, body }, 'Failed to create item');
  return { status: 500, body: { error: 'INTERNAL_SERVER_ERROR', message: 'Failed to create item' } };
}

/**
 * Whether a consent-less self-create must be rejected: true iff the domain
 * gates go-live on `consent_required` AND a profile_creation consent version is
 * configured (nothing to accept ⇒ not demanded).
 */
export async function selfCreateNeedsConsent(body: ProfileCreateBody): Promise<boolean> {
  const gates = await resolveGoLiveGates(body.item_network, body.item_domain);
  if (!gates.includes('consent_required')) return false;
  const requiredVersion = await resolveConsentVersion({
    network: body.item_network,
    category: 'profile_creation',
  });
  return requiredVersion !== null;
}

/**
 * Whether a create that carries consent may promote straight to `live`. On a
 * guardian-gated domain only a proven adult self-promotes; a minor or unknown
 * age stays draft until guardian consent (fail-closed).
 */
async function resolveSelfConsentPromotes(
  body: ProfileCreateBody,
  userId: string,
): Promise<boolean> {
  if (body.consent == null) return false;
  const networkConfig = await getNetworkConfigById(body.item_network);
  if (!guardianConsentRequired(networkConfig, body.item_domain)) return true;
  // A minor's profile needs the guardian's consent row (profile-consent finalize).
  if (body.subject_birth_year != null) return false;
  const age = await getAccountAge(userId);
  return !(age === null || isMinor(age));
}

type SubjectFieldsError = { status: 400 | 422; body: { error: string; message: string } };

/**
 * `subject_birth_year` marks a minor's profile held by their guardian's
 * account (#1095). Only the guardian in their own session may set it, only on
 * a domain that requires guardian consent, and only for a subject aged 18 or
 * under this year (the same rule as `isMinor`).
 */
export async function subjectFieldsError(
  request: FastifyRequest,
  body: ProfileCreateBody,
  isAdminApiCaller: boolean,
): Promise<SubjectFieldsError | null> {
  if (body.subject_birth_year == null) {
    return body.subject_contact == null
      ? null
      : {
          status: 400,
          body: { error: 'SUBJECT_BIRTH_YEAR_REQUIRED', message: 'subject_contact needs subject_birth_year' },
        };
  }
  const ownSession =
    !isAdminApiCaller &&
    !request.headers['x-api-key'] &&
    request.service_client_id === undefined &&
    request.forwarded_user === undefined;
  if (!ownSession) {
    return {
      status: 422,
      body: {
        error: 'U18_NOT_ALLOWED',
        message: "A minor's profile is created by their parent or guardian, signed in to the app.",
      },
    };
  }
  return subjectValuesError(body);
}

/** The subject fields' own checks, whoever the caller is: the domain takes a minor's profile and the year is a minor's. */
export async function subjectValuesError(body: ProfileCreateBody): Promise<SubjectFieldsError | null> {
  if (body.subject_birth_year == null) {
    return body.subject_contact == null
      ? null
      : {
          status: 400,
          body: { error: 'SUBJECT_BIRTH_YEAR_REQUIRED', message: 'subject_contact needs subject_birth_year' },
        };
  }
  const networkConfig = await getNetworkConfigById(body.item_network);
  if (!guardianConsentRequired(networkConfig, body.item_domain)) {
    return {
      status: 422,
      body: {
        error: 'SUBJECT_NOT_ALLOWED_ON_DOMAIN',
        message: "This domain does not take a minor's profile.",
      },
    };
  }
  const now = new Date();
  if (body.subject_birth_year > now.getUTCFullYear() || !isMinorBirthYear(body.subject_birth_year, now)) {
    return {
      status: 422,
      body: {
        error: 'INVALID_SUBJECT_BIRTH_YEAR',
        message: 'subject_birth_year must be the birth year of a subject aged 18 or under this year',
      },
    };
  }
  return null;
}

// Who owns the new item: the caller, or `created_by` for an admin api-key caller.
type CreateOwner =
  | { userId: string; isAdminApiCaller: boolean }
  | { status: 400 | 403; body: { error: string; message: string } };

function resolveCreateOwner(
  request: CreateItemRequest,
  callerId: string,
  callerRole: string | null | undefined
): CreateOwner {
  const body = request.body;

  // Creating on behalf of another user (`created_by`) is reserved for admin
  // api-key callers. A UI session owns what it creates even when the user has
  // an admin role, so a signed-in admin creating their own profile does not
  // hit CREATED_BY_REQUIRED.
  const isApiKeyCaller = Boolean(request.headers['x-api-key']);
  const isAdminApiCaller = isApiKeyCaller && callerRole === 'admin';

  if (!isAdminApiCaller && body.created_by) {
    return {
      status: 403,
      body: {
        error: 'FORBIDDEN_CREATED_BY',
        message: 'created_by may only be set by an admin api-key caller',
      },
    };
  }

  if (isAdminApiCaller && !body.created_by) {
    return {
      status: 400,
      body: {
        error: 'CREATED_BY_REQUIRED',
        message: 'created_by is required when an admin api-key creates an item',
      },
    };
  }

  // The same answer as a well-formed id with no account (the 23503 mapping above).
  if (isAdminApiCaller && body.created_by && !isAccountId(body.created_by)) {
    return {
      status: 400,
      body: {
        error: 'INVALID_REFERENCE',
        message: 'One or more referenced entities do not exist, including the authenticated user',
      },
    };
  }

  return {
    userId: isAdminApiCaller ? (body.created_by as string) : callerId,
    isAdminApiCaller,
  };
}

export const create_item_handler = withIdempotencyKey('item.create', createItem);

async function createItem(
  request: CreateItemRequest,
  reply: FastifyReply,
  idemScope: IdempotencyScope | null
) {
  const callerId = request.user?.id;
  const callerRole = request.user?.role;
  const body = request.body;

  if (!callerId) {
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authenticated user is required to create an item',
    });
  }

  const owner = resolveCreateOwner(request, callerId, callerRole);
  if ('status' in owner) {
    return reply.code(owner.status).send(owner.body);
  }
  const { userId, isAdminApiCaller } = owner;

  const subjectError = await subjectFieldsError(request, body, isAdminApiCaller);
  if (subjectError) return reply.code(subjectError.status).send(subjectError.body);

  // A self create must carry consent when the domain gates go-live on
  // `consent_required` and a profile_creation statement is configured: the
  // UI's consent gate is client-side only, so this is the server-side
  // guarantee. The admin on-behalf (bulk) path is exempt; those participants
  // are gated at first login.
  if (!isAdminApiCaller && !body.consent && (await selfCreateNeedsConsent(body))) {
    return reply.code(400).send({
      error: 'CONSENT_REQUIRED',
      message: 'profile_creation consent is required to create this item',
    });
  }

  if (!isServedDomainBinding(body.item_network, body.item_domain)) {
    return await replyForUnservedDomain(
      reply,
      body.item_network,
      body.item_domain
    );
  }

  const outcome = await createProfile(request, {
    body,
    ownerId: userId,
    consentUserId: callerId,
    consent: { kind: 'self' },
    idemScope,
    response: (_tx, c) => Promise.resolve(createdBody(c)),
  });
  if (outcome.ok) return reply.code(201).send(outcome.body);
  if (outcome.reason === 'partition_failed') {
    return reply.code(500).send({
      error: 'PARTITION_SETUP_FAILED',
      message: 'Failed to prepare storage for item type',
    });
  }
  const mapped = mapCreateItemError(outcome.err, request.log, body);
  return reply.code(mapped.status).send(mapped.body);
}

/** What `createItemInternal` reports about the row it inserted. */
export type CreatedItem = Awaited<ReturnType<typeof createItemInternal>>;

export interface ProfileCreateInput<B> {
  body: ProfileCreateBody;
  /** The account that owns the profile (`items.created_by`). */
  ownerId: string;
  /** The account the profile_creation consent row is recorded against. */
  consentUserId: string;
  /** The org that becomes the custodian; without one, the inherit rule applies. */
  custodianOrgId?: string;
  sourceId?: string;
  /**
   * How a `consent` block is recorded. `self` is the owner's own acceptance,
   * written beside the item. `participant` records it through the
   * `/admin/participant` ledger path (terms and privacy first, then the
   * promotion), for an org acting for the person. `none` records nothing,
   * whatever the body sends: the profile stays draft until the person accepts.
   */
  consent:
    | { kind: 'self' }
    | { kind: 'participant'; channel: RecordParticipantConsentArgs['channel'] }
    | { kind: 'none' };
  idemScope: IdempotencyScope | null;
  /**
   * A child session's create: the `subject` row is written from the child's
   * identity row (its id and sign-in contact), never from the body.
   */
  subjectIdentity?: { identityId: string; contactId: string };
  /** Runs first inside the create transaction (a refusal throws and rolls back). */
  beforeInsert?: (tx: DbOrTx) => Promise<void>;
  /** The 201 body, built inside the transaction so the Idempotency-Key replay stores the same one. */
  response: (tx: DbOrTx, created: CreatedItem) => Promise<B>;
}

export type ProfileCreateOutcome<B> =
  | { ok: true; created: CreatedItem; body: B }
  | { ok: false; reason: 'partition_failed' }
  | { ok: false; reason: 'error'; err: unknown };

/**
 * The profile create shared by `/item/create` and `POST /items`: storage,
 * locations, then item + consent in one transaction, then event, cache and
 * owner notice after commit. The caller has already decided who owns it and
 * maps a failure to its own error shape.
 */
export async function createProfile<B>(
  request: FastifyRequest,
  input: ProfileCreateInput<B>,
): Promise<ProfileCreateOutcome<B>> {
  const { body, ownerId } = input;
  try {
    await ensureItemPartition(
      db,
      body.item_network,
      body.item_domain
    );
  } catch (err) {
    request.log.error(
      {
        err,
        item_network: body.item_network,
        item_domain: body.item_domain,
        item_type: body.item_type,
      },
      'Failed to ensure item partition'
    );
    return { ok: false, reason: 'partition_failed' };
  }

  // Caller-resolved coordinates skip the geocoder, so they are held to the
  // configured country here instead.
  try {
    await assertSuppliedLocationsInCountry(body.item_locations);
  } catch (err) {
    return { ok: false, reason: 'error', err };
  }

  // Backend geocoding: resolve coordinates from the schema's location field when
  // the client supplied none. Shared with the admin-participant onboarding path
  // (create_profile_item) so both store item_locations identically.
  const item_locations = await resolveLocationsForCreate({
    item_network: body.item_network,
    item_domain: body.item_domain,
    item_type: body.item_type,
    item_state: body.item_state ?? {},
    provided: body.item_locations,
    log: request.log,
  });

  const selfConsentPromotes =
    input.consent.kind === 'self' ? await resolveSelfConsentPromotes(body, ownerId) : false;

  try {
    // Item + consent in one transaction: a consent-write failure rolls the item
    // back (never a PII item without a consent row). Event and cache
    // invalidation happen only after commit.
    const actor = requestActor(request);
    const { created, responseBody } = await db.transaction(async (tx) => {
      if (input.beforeInsert) await input.beforeInsert(tx);

      // Tag the user with the default aggregator before the item is
      // classified: `classify_item` reads the tag through `owner_required`, so
      // otherwise a new signup's first profile lands in `draft`.
      //
      // Runs on every create, not just the first, so users who signed up
      // before a default was nominated still get tagged; the `IS NULL` guard
      // makes it a no-op for an already-owned user. Uses the request's network
      // because deriving it from the bare domain is ambiguous when two served
      // networks declare the same domain.
      await tagUserWithDefaultAggregator(tx, ownerId, body.item_network, body.item_domain, actor);

      const c = await createItemInternal(tx, {
        item_network: body.item_network,
        item_domain: body.item_domain,
        item_type: body.item_type,
        item_state: body.item_state ?? {},
        item_locations,
        created_by: ownerId,
        // A consent block on create is the profile_creation acceptance (the
        // only create-time category), so classify with it now. Admin/bulk
        // callers omit it and stay draft until /consent/profile-accept; a
        // gated minor is forced draft.
        consent_accepted: selfConsentPromotes,
        ...(body.subject_birth_year == null
          ? {}
          : {
              subject_birth_year: body.subject_birth_year,
              subject_contact: body.subject_contact,
              ...(input.subjectIdentity === undefined ? {} : { subject_identity: input.subjectIdentity }),
            }),
        ...(input.custodianOrgId === undefined ? {} : { acting_aggregator_org_id: input.custodianOrgId }),
        ...(input.sourceId === undefined ? {} : { source_id: input.sourceId }),
        actor,
        log: request.log,
      });

      const { blockedByConsentPromotion, promotedByConsent } = await recordCreateConsent(
        tx,
        input,
        c.itemId,
        actor,
      );

      const done = {
        ...c,
        lifecycleStatus: promotedByConsent ? 'live' : c.lifecycleStatus,
        blockedByLiveLimit: c.blockedByLiveLimit || blockedByConsentPromotion,
      };
      const built = await input.response(tx, done);
      await saveResponse(tx, input.idemScope, 201, built);
      return { created: done, responseBody: built };
    });

    await publishItemEvent(
      {
        item_network: body.item_network,
        item_domain: body.item_domain,
        item_type: body.item_type,
        item_id: created.itemId,
        op: 'upsert',
      },
      request.log,
    );

    await invalidateItemFetchCache(body.item_network, body.item_domain).catch((err) =>
      request.log.warn({ err }, 'cache invalidation after create failed'),
    );

    notifyCreated(request, ownerId, body, created);

    return { ok: true, created, body: responseBody };
  } catch (err) {
    // A concurrent request with the same key won; withIdempotencyKey answers it.
    if (isIdempotencyConflict(err)) throw err;
    return { ok: false, reason: 'error', err };
  }
}

/**
 * Records the create-time `consent` block as `input.consent` says, inside the
 * create transaction. A write failure throws `ConsentWriteError`.
 */
async function recordCreateConsent<B>(
  tx: DbOrTx,
  input: ProfileCreateInput<B>,
  itemId: string,
  actor: ReturnType<typeof requestActor>,
): Promise<{ blockedByConsentPromotion: boolean; promotedByConsent: boolean }> {
  const consent = input.body.consent;
  if (consent && input.consent.kind === 'participant') {
    try {
      const recorded = await recordParticipantConsent(tx, {
        compliance: [{ key: 'profile_creation', value: true }],
        userId: input.ownerId,
        itemId,
        network: input.body.item_network,
        // As `/admin/participant`: the default brand's version.
        brand: null,
        channel: input.consent.channel,
        acceptedAt: new Date(),
        actor,
      });
      return { blockedByConsentPromotion: recorded.blockedByLiveLimit, promotedByConsent: recorded.promoted };
    } catch (err) {
      throw new ConsentWriteError(err instanceof Error ? err.message : 'consent write failed');
    }
  }
  if (consent && input.consent.kind === 'self') await recordSelfConsent(tx, input, itemId, consent.brand);
  return { blockedByConsentPromotion: false, promotedByConsent: false };
}

/** Writes the owner's own profile_creation acceptance beside the item. */
async function recordSelfConsent<B>(
  tx: DbOrTx,
  input: ProfileCreateInput<B>,
  itemId: string,
  brand: string | null | undefined,
): Promise<void> {
  const network = input.body.item_network;
  // Version is derived server-side from the loaded consent config, never
  // trusted from the client (the ledger stores only category + version).
  const profileVersion = await resolveConsentVersion({ network, brand, category: 'profile_creation' });
  if (profileVersion === null) {
    throw new ConsentWriteError(`profile_creation consent version not configured for ${network}`);
  }
  try {
    await tx.insert(consent_record).values({
      level: 'item',
      consentCategory: 'profile_creation',
      userId: input.consentUserId,
      itemId,
      network,
      brand: brand ?? null,
      documentVersion: profileVersion,
      source: 'profile',
      acceptedAt: new Date(),
    });
  } catch (err) {
    throw new ConsentWriteError(err instanceof Error ? err.message : 'consent write failed');
  }
}

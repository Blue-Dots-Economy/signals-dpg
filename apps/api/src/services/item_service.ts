import { isDeepStrictEqual } from 'node:util';
import { and, count, eq, ne, sql, type SQL } from 'drizzle-orm';
import {
  getDomainItemSchema,
  getDomainNamedContacts,
  getDomainItemTypes,
  getInstanceCustomItemSchemaUrl,
  isLocationFieldPrivate,
  maskPrivateState,
  mergeMasksIntoPublic,
  mergeItemStateWithPrivate,
  primaryAddressChanged,
  isPrimaryAddressBlank,
  splitItemStateByPrivacy,
  validateAgainstJsonSchema,
  JsonSchemaValidationError,
} from '@dpg/schemas';
import { classify_item, DEFAULT_GO_LIVE_GATES, type GoLiveGate } from './items/classifier.js';
import type { DbOrTx } from '@/services/db_types';
import { addSubjectContact, linkSubjectIdentity, syncProfileContacts } from './items/profile_contacts.js';
import {
  bindingKey,
  defaultAggregatorQuery,
  resolveOwnerGateContext,
  type OwnerGateContext,
} from './aggregator/default_aggregator.js';
import { recordUserDomain } from './items/single_domain_lock.js';
import { hasAcceptedProfileConsent } from './consent_acceptance.js';
import { is_populated } from './metrics/profile_completion.js';
import { applyVerificationEditCheck, type EditCheckResult } from './verification/edit_check.js';
import { decryptPiiBlob, encryptPiiBlob, getPiiKey } from '@dpg/auth';
import { items } from '@dpg/database';
import { consent_record } from '@api/db/postgres/schema';
import { findAccountById } from '@/services/accounts/account_store';
import { db } from '@api/db/postgres/drizzle_config';
import { isServedDomainBinding } from '@/utils/served_domain_guard';
import { guardianItemDocumentRow, guardianProfileConsentRow } from './guardian_consent_rows';
import { getNetworkConfigById } from '@/network_configs';
import { guardianConsentRequired, isMinor } from '@/services/minor';
import { isMinorProfile, lockProfileOwner } from '@/services/minor_profile';
import { countWards } from '@/services/minor_wards';
import { isEligibleGuardian, readGuardianFacts } from '@/services/guardian_eligibility';
import { geocodeLocationsFromState } from '@/services/geocoding/resolve_locations_for_create';
import { findLocationOutsideCountry } from '@/services/geocoding/country_boundary';
import { jitterCoordinate } from '@/services/geocoding/jitter';
import {
  buildNetworkItemSchemaUrl,
  getOrFetchSchemaByUrl,
} from '@/network_schema_cache';
import { apiConfig, getCurrentApiBaseUrl, geocodingConfig } from '@/config';

export type ItemLocation = { lat: number; lng: number; label?: string };
export function primaryLocation(locs: ItemLocation[] | null | undefined): ItemLocation | null {
  return locs && locs.length > 0 ? locs[0] : null;
}

/**
 * Order-sensitive equality of two location arrays (coords + label). The update
 * path uses it to detect echoed-back stored (already jittered) coordinates, so
 * they are not jittered twice.
 */
export function sameLocations(a: ItemLocation[], b: ItemLocation[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (l, i) =>
      l.lat === b[i].lat && l.lng === b[i].lng && (l.label ?? undefined) === (b[i].label ?? undefined),
  );
}

/**
 * Jitters the coordinates of a private (PII) primary location field so the
 * exact address is never persisted: each point moves to a deterministic spot in
 * the configured annulus (default 100–250 m, see geocoding/jitter.ts). This is
 * the authoritative server-side transform, so exact coordinates from any API
 * caller are jittered before storage. Non-private fields are returned unchanged.
 */
export function jitterPrivateLocations(
  locations: ItemLocation[],
  itemSchema: Record<string, unknown> | null | undefined,
): ItemLocation[] {
  if (locations.length === 0 || !itemSchema || !isLocationFieldPrivate(itemSchema)) {
    return locations;
  }
  return locations.map((loc) =>
    jitterCoordinate(loc, geocodingConfig.jitter_min_meters, geocodingConfig.jitter_max_meters, getPiiKey()),
  );
}

/**
 * The coordinates to store for an item: private location fields are jittered,
 * others are stored as supplied. Does not geocode; the create/update paths do.
 */
function locationsForStorage(
  provided: ItemLocation[],
  itemSchema: Record<string, unknown> | null | undefined
): ItemLocation[] {
  return jitterPrivateLocations(provided, itemSchema);
}

export class ItemServiceError extends Error {
  statusCode: number;
  errorCode: string;
  /**
   * Extra machine-readable fields merged into the route's error body, e.g.
   * `limit_type` on PROFILE_LIMIT_REACHED or `fields` on INVALID_ITEM_STATE.
   * These are part of the published error contract for external clients even
   * where the in-repo UI does not read them.
   */
  details?: Record<string, unknown>;
  constructor(
    statusCode: number,
    errorCode: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.details = details;
  }
}

export type { DbOrTx } from '@/services/db_types';

/**
 * A schema failure on `item_state` as the 400 every item write returns. Carries
 * the validator's per-field map as `fields` (merged into the route's error
 * body), so a caller can point at the offending input without parsing the
 * message — a bulk CSV column, a form field.
 */
function invalidItemStateError(err: unknown): ItemServiceError {
  return new ItemServiceError(
    400,
    'INVALID_ITEM_STATE',
    err instanceof Error ? err.message : 'Invalid item_state',
    err instanceof JsonSchemaValidationError ? { fields: err.fields } : undefined,
  );
}

/**
 * Rejects caller-supplied coordinates outside the configured country.
 *
 * Only for points the caller resolved (a bulk `geo_location` cell, an
 * autocomplete pick, a partner's `item_locations`), which skip the geocoder's
 * own country restriction. Geocoded points are not checked: geocoding is
 * best-effort and a point on a simplified border line must not fail a
 * registration. A no-op when `GEOCODING_COUNTRY` (or the boundary file) is unset.
 *
 * @throws {ItemServiceError} 400 LOCATION_OUTSIDE_COUNTRY, naming the point so a
 *   bulk operator can find the row.
 */
export async function assertSuppliedLocationsInCountry(
  points: readonly ItemLocation[] | undefined,
): Promise<void> {
  if (!points?.length) return;
  const outside = await findLocationOutsideCountry(points);
  if (!outside) return;
  throw new ItemServiceError(
    400,
    'LOCATION_OUTSIDE_COUNTRY',
    `Location ${outside.lat}, ${outside.lng} is outside the allowed region (${geocodingConfig.country}).`,
  );
}

/**
 * Whether `userId` is the creator of the item, queried on the full partition
 * key so Postgres can prune partitions.
 */
export async function isItemOwnedBy(
  userId: string,
  ref: { network: string; item_domain: string; item_type: string; item_id: string },
  exec: DbOrTx = db,
): Promise<boolean> {
  const [owner] = await exec
    .select({ created_by: items.created_by })
    .from(items)
    .where(and(
      eq(items.item_network, ref.network),
      eq(items.item_domain, ref.item_domain),
      eq(items.item_type, ref.item_type),
      eq(items.item_id, ref.item_id),
      eq(items.created_by, userId),
    ))
    .limit(1);
  return Boolean(owner);
}

export interface CreateItemServiceParams {
  item_network: string;
  item_domain: string;
  item_type: string;
  item_state?: Record<string, unknown>;
  item_locations?: ItemLocation[];
  created_by: string;
  /**
   * Whether profile_creation consent is accepted as part of this create. When
   * true, a complete item can go `live` immediately; when false (admin/bulk
   * onboarding, or a gated minor), it stays `draft` until
   * POST /consent/profile-accept promotes it. Defaults to false.
   */
  consent_accepted?: boolean;
  /**
   * Skip the per-user profile limits (the domain's `profile_limits`, else
   * MAX_PROFILES_PER_USER). For trusted internal callers such as seed scripts
   * only; every request-driven create path is capped.
   */
  skip_profile_limit?: boolean;
  /** The partner's batch id (a bulk upload) the profile was created from, if any. */
  source_id?: string;
  /** `updated_by` identity (`account:<id>` or `service:<client>`) for account columns this create writes. */
  actor: string;
  /**
   * The aggregator org creating this profile on the person's behalf. It becomes
   * the custodian; without one, see `inheritedCustodian`.
   */
  acting_aggregator_org_id?: string;
  /** Request logger for a named-contact value that could not be used. */
  log?: ContactSyncLog;
  /** Birth year of a minor subject whose guardian owns the profile (#1095). */
  subject_birth_year?: number;
  /** The minor's own phone or email, linked under the reserved `subject` role. */
  subject_contact?: { phone?: string; email?: string };
  /** A child session's create: the subject row names this identity row and its sign-in contact. */
  subject_identity?: { identityId: string; contactId: string };
}

export interface UpdateItemServiceBody {
  item_state?: Record<string, unknown>;
  item_locations?: ItemLocation[];
}

async function resolveSchema(params: {
  item_network: string;
  item_domain: string;
  item_type: string;
  submittedItemState: Record<string, unknown>;
}) {
  const itemInstanceUrl = getCurrentApiBaseUrl();
  let itemSchemaUrl = `${itemInstanceUrl}/api/v1/network/schema/${encodeURIComponent(params.item_network)}/${encodeURIComponent(params.item_domain)}/${encodeURIComponent(params.item_type)}`;

  if (!isServedDomainBinding(params.item_network, params.item_domain)) {
    throw new ItemServiceError(
      400,
      'UNSERVED_DOMAIN',
      `Domain "${params.item_domain}" is not served by network "${params.item_network}"`
    );
  }

  let networkConfig;
  try {
    networkConfig = await getNetworkConfigById(params.item_network);
  } catch (err) {
    throw new ItemServiceError(
      400,
      'INVALID_ITEM_STATE',
      err instanceof Error ? err.message : 'Network config not found'
    );
  }

  const supportedItemTypes = getDomainItemTypes(networkConfig, params.item_domain);
  if (!supportedItemTypes.includes(params.item_type)) {
    throw new ItemServiceError(
      400,
      'INVALID_ITEM_STATE',
      `Item type "${params.item_type}" is not defined for domain "${params.item_domain}" in network "${params.item_network}".`
    );
  }

  let itemSchema: Record<string, unknown> | null = null;
  const expectedSchemaUrl = getInstanceCustomItemSchemaUrl(networkConfig, {
    domain: params.item_domain,
    instanceUrl: itemInstanceUrl,
    itemType: params.item_type,
  });

  if (expectedSchemaUrl) {
    itemSchemaUrl = expectedSchemaUrl;
    itemSchema = await getOrFetchSchemaByUrl({
      schemaUrl: expectedSchemaUrl,
      network: params.item_network,
      domain: params.item_domain,
      itemType: params.item_type,
      instanceUrl: itemInstanceUrl,
      kind: 'instance_custom_item_schema',
    });
  }

  if (!itemSchema) {
    itemSchema = getDomainItemSchema(
      networkConfig,
      params.item_domain,
      params.item_type
    );
    itemSchemaUrl =
      buildNetworkItemSchemaUrl({
        networkConfig,
        domain: params.item_domain,
        itemType: params.item_type,
      }) ?? itemSchemaUrl;
  }

  try {
    const required = Array.isArray((itemSchema as { required?: unknown }).required)
      ? ((itemSchema as { required?: string[] }).required as string[])
      : [];
    validateAgainstJsonSchema(itemSchema, params.submittedItemState, 'item_state', {
      allowAdditionalProperties: apiConfig.allow_extra_schema_data,
      ignoredKeys: required,
    });
  } catch (err) {
    throw invalidItemStateError(err);
  }

  const itemState = splitItemStateByPrivacy(itemSchema, params.submittedItemState);
  return { itemSchemaUrl, itemState, itemInstanceUrl, itemSchema };
}

const LIVE_LIMIT_DRAFT_MESSAGE =
  'Live profile limit reached. This profile has been saved as a draft. Pause or retire any live profile to publish it.';
export const LIVE_LIMIT_UNPAUSE_MESSAGE =
  'Live profile limit reached. Pause or retire any live profile to unpause this one.';
/**
 * True when the live limit is the only gate that kept a profile in draft, i.e.
 * it would be live with a free slot. The classifier stays gate-agnostic; the
 * limit's meaning lives here.
 */
export function isBlockedOnlyByLiveLimit(c: { failed_gates?: readonly GoLiveGate[] }): boolean {
  return c.failed_gates?.length === 1 && c.failed_gates[0] === 'live_limit';
}

const LIVE_LIMIT_DRAFTS_MESSAGE =
  'Live profile limit reached. Some profiles have stayed as drafts. Pause or retire any live profile to publish them.';

/**
 * Response extra for a write the live limit kept in draft; empty otherwise.
 * `namesProfile: false` for a call that names no profile (an age write that
 * promoted the user's drafts), which may cover several.
 */
export function liveLimitMessage(
  r: { blockedByLiveLimit: boolean },
  namesProfile = true,
): { message?: string } {
  if (!r.blockedByLiveLimit) return {};
  return { message: namesProfile ? LIVE_LIMIT_DRAFT_MESSAGE : LIVE_LIMIT_DRAFTS_MESSAGE };
}
const TOTAL_LIMIT_MESSAGE =
  'This account has reached its profile limit. Retire any profile to add another.';

interface ProfileLimits {
  /** Max live profiles, or null when the domain sets no live limit. */
  live: number | null;
  /** Max non-retired profiles. */
  total: number;
}

/**
 * Per-user profile limits for a (network, domain): the domain's
 * `profile_limits`, else no live limit and `MAX_PROFILES_PER_USER` as total.
 * A config read error propagates: an outage must not pass as a limit.
 */
async function resolveProfileLimits(network: string, domain: string): Promise<ProfileLimits> {
  const cfg = await getNetworkConfigById(network);
  const limits = cfg.domains.find((d) => d.id === domain)?.profile_limits;
  return limits ?? { live: null, total: apiConfig.max_profiles_per_user };
}

type ProfileScope = Pick<
  CreateItemServiceParams,
  'created_by' | 'item_network' | 'item_domain' | 'item_type'
>;


/** Count the owner's profiles in this scope matching `status`. */
async function countProfiles(exec: DbOrTx, scope: ProfileScope, status: SQL): Promise<number> {
  const [row] = await exec
    .select({ n: count() })
    .from(items)
    .where(
      and(
        eq(items.created_by, scope.created_by),
        eq(items.item_network, scope.item_network),
        eq(items.item_domain, scope.item_domain),
        eq(items.item_type, scope.item_type),
        status,
      ),
    );
  return row?.n ?? 0;
}

/**
 * Enforce the total profile limit on create, inside the caller's transaction.
 * Throws 409 PROFILE_LIMIT_REACHED (`limit_type: 'total'`) at the limit.
 *
 * Retired rows do not hold a slot: retiring is the remedy the 409 message
 * offers. This is safe only because `retired` is terminal (no
 * retire-create-unretire path); revisit if retire becomes reversible. The
 * filter is a denylist so any future lifecycle state still consumes a slot.
 */
async function assertProfileLimit(exec: DbOrTx, params: ProfileScope): Promise<void> {
  const { total } = await resolveProfileLimits(params.item_network, params.item_domain);
  if (!Number.isFinite(total)) return;
  await lockProfileOwner(exec, params.created_by);

  if ((await countProfiles(exec, params, ne(items.lifecycle_status, 'retired'))) >= total) {
    throw new ItemServiceError(409, 'PROFILE_LIMIT_REACHED', TOTAL_LIMIT_MESSAGE, {
      limit_type: 'total',
    });
  }
}

/**
 * Refuse a second profile of the same (account, network, domain, type) held by
 * the same custodian org, inside the caller's transaction and under the
 * per-owner lock, so two concurrent creates cannot both pass. Another org may
 * still create its own profile under the same account.
 *
 * @throws {ItemServiceError} 409 PROFILE_EXISTS with the held `item_id`.
 */
export async function assertNoHeldProfile(
  exec: DbOrTx,
  scope: ProfileScope & { custodian_org_id: string },
): Promise<void> {
  await lockProfileOwner(exec, scope.created_by);
  const [held] = await exec
    .select({ item_id: items.item_id })
    .from(items)
    .where(
      and(
        eq(items.item_network, scope.item_network),
        eq(items.item_domain, scope.item_domain),
        eq(items.item_type, scope.item_type),
        eq(items.created_by, scope.created_by),
        eq(items.custodian_org_id, scope.custodian_org_id),
        ne(items.lifecycle_status, 'retired'),
      ),
    )
    .limit(1);
  if (held) {
    throw new ItemServiceError(409, 'PROFILE_EXISTS', 'The caller already holds this profile for the account.', {
      item_id: held.item_id,
    });
  }
}

/**
 * `MAX_WARDS_PER_GUARDIAN`: the owner's live and draft minor profiles,
 * counted under the same per-owner lock as the profile cap (#1095).
 */
export const WARD_LIMIT_MESSAGE = (): string =>
  `A guardian can hold at most ${apiConfig.max_wards_per_guardian} minors' profiles.`;

/**
 * Whether the owner already holds `MAX_WARDS_PER_GUARDIAN` wards (`countWards`),
 * so a minor's profile write (a create, or an unpause) is refused. Takes the
 * per-owner lock so concurrent writes are counted one after the other.
 */
export async function wardLimitReached(exec: DbOrTx, ownerId: string): Promise<boolean> {
  await lockProfileOwner(exec, ownerId);
  return (await countWards(exec, ownerId)) >= apiConfig.max_wards_per_guardian;
}

async function assertWardLimit(exec: DbOrTx, ownerId: string): Promise<void> {
  if (await wardLimitReached(exec, ownerId)) {
    throw new ItemServiceError(409, 'GUARDIAN_WARD_LIMIT', WARD_LIMIT_MESSAGE());
  }
}

/**
 * The `live_limit` gate context: whether the owner has a free live slot in this
 * scope. Takes the scope lock first so two writes can't both take the last
 * slot. Returns undefined when the gate is not configured.
 */
export async function resolveLiveSlotFree(
  exec: DbOrTx,
  gates: readonly GoLiveGate[],
  scope: ProfileScope,
): Promise<boolean | undefined> {
  if (!gates.includes('live_limit')) return undefined;
  const { live } = await resolveProfileLimits(scope.item_network, scope.item_domain);
  // The gate comes from `profile_limits`; a missing limit means the config
  // changed between reads: fail closed (stay draft).
  if (live === null) return false;
  await lockProfileOwner(exec, scope.created_by);
  return (await countProfiles(exec, scope, eq(items.lifecycle_status, 'live'))) < live;
}

/**
 * The custodian of a profile created with no aggregator acting for the person:
 * the custodian of their newest non-retired profile in the same (network,
 * domain), so a second profile stays with the org already looking after them,
 * including one that custody was moved to; else that binding's default
 * aggregator; else NULL. Never the account's onboarding org, which may have
 * been set for another domain. Evaluated inside the INSERT, so it sees this
 * transaction's earlier writes.
 */
const inheritedCustodian = (
  params: Pick<CreateItemServiceParams, 'created_by' | 'item_network' | 'item_domain'>,
): SQL => sql`coalesce(
  (SELECT custodian_org_id FROM items
    WHERE item_network = ${params.item_network}
      AND item_domain = ${params.item_domain}
      AND created_by = ${params.created_by}
      AND lifecycle_status <> 'retired'
    ORDER BY created_at DESC, item_id DESC
    LIMIT 1),
  (${defaultAggregatorQuery(bindingKey(params.item_network, params.item_domain))}))`;

/** The `warn` of a request logger; named-contact sync logs through it. */
export type ContactSyncLog = { warn: (obj: Record<string, unknown>, msg: string) => void };

/**
 * Keeps the profile's `profile_contact` rows in step with its named-contact
 * fields, in the caller's transaction (a savepoint when one is open). Runs
 * only when the domain declares `named_contacts`, and on an update only when
 * the delta touches a named field. `state` is the full plaintext state.
 */
async function syncNamedContacts(
  exec: DbOrTx,
  input: {
    itemId: string;
    itemNetwork: string;
    itemDomain: string;
    ownerAccountId: string;
    state: Record<string, unknown>;
    actor: string;
    delta?: Record<string, unknown>;
  },
  log: ContactSyncLog | undefined,
): Promise<void> {
  const entries = getDomainNamedContacts(
    await getNetworkConfigById(input.itemNetwork),
    input.itemNetwork,
    input.itemDomain,
  );
  if (entries.length === 0) return;
  const delta = input.delta;
  if (
    delta !== undefined &&
    !entries.some((e) => (e.phone !== undefined && e.phone in delta) || (e.email !== undefined && e.email in delta))
  ) {
    return;
  }
  const result = await exec.transaction((tx) =>
    syncProfileContacts(tx, {
      itemId: input.itemId,
      itemNetwork: input.itemNetwork,
      itemDomain: input.itemDomain,
      ownerAccountId: input.ownerAccountId,
      state: input.state,
      actor: input.actor,
    }),
  );
  if (result.skipped > 0) {
    // Counts only: the skipped values are personal data.
    log?.warn(
      { itemId: input.itemId, network: input.itemNetwork, domain: input.itemDomain, skipped: result.skipped },
      'named contact values skipped: not a valid phone or email',
    );
  }
}

export async function createItemInternal(
  exec: DbOrTx,
  params: CreateItemServiceParams
) {
  const submittedItemState = params.item_state ?? {};
  const { itemSchemaUrl, itemState, itemInstanceUrl, itemSchema } = await resolveSchema({
    item_network: params.item_network,
    item_domain: params.item_domain,
    item_type: params.item_type,
    submittedItemState,
  });

  // Enforced here so every create path (item/create, admin/participant,
  // aggregator bulk + reg-links) inherits the cap atomically.
  if (!params.skip_profile_limit) {
    await assertProfileLimit(exec, params);
  }
  if (params.subject_birth_year !== undefined) {
    await assertWardLimit(exec, params.created_by);
  }
  await recordUserDomain(exec, params.created_by, params.item_domain, params.actor);

  const masked = maskPrivateState(itemSchema, itemState.privateState);
  const itemStateForStorage = mergeMasksIntoPublic(itemState.publicState, masked);
  const encryptedPrivate =
    Object.keys(itemState.privateState).length === 0
      ? ''
      : encryptPiiBlob(JSON.stringify(itemState.privateState), getPiiKey());

  // A create carrying consent is the profile_creation acceptance, so it can go
  // live now. Consent-less callers stay draft until POST /consent/profile-accept.
  // For a gated minor create_item passes `consent_accepted=false` (self-consent
  // must not promote a minor); guardian consent promotes later via
  // promoteItemOnProfileConsent.
  const goLiveGates = await resolveGoLiveGates(params.item_network, params.item_domain);
  const classification = classify_item({
    schema: itemSchema as { required?: string[] },
    merged_state: submittedItemState,
    current_status: 'draft',
    // Read-only gate check. create_item calls `tagUserWithDefaultAggregator`
    // earlier in this same transaction.
    owner_context: await ownerGateContext(
      exec,
      goLiveGates,
      params.created_by,
      params.item_network,
      params.item_domain,
    ),
    // No separate guardian check here: create_item already passes false for a
    // gated minor.
    consent_accepted: params.consent_accepted ?? false,
    gates: goLiveGates,
    live_slot_free: params.skip_profile_limit
      ? true
      : await resolveLiveSlotFree(exec, goLiveGates, params),
  });

  const itemLocations = locationsForStorage(params.item_locations ?? [], itemSchema);

  const result = await exec
    .insert(items)
    .values({
      item_network: params.item_network,
      item_type: params.item_type,
      item_domain: params.item_domain,
      item_instance_url: itemInstanceUrl,
      item_schema_url: itemSchemaUrl,
      item_state: itemStateForStorage,
      item_private_state: encryptedPrivate,
      item_locations: itemLocations,
      created_by: params.created_by,
      custodian_org_id: params.acting_aggregator_org_id ?? inheritedCustodian(params),
      lifecycle_status: classification.lifecycle_status,
      source_id: params.source_id ?? null,
      subject_birth_year: params.subject_birth_year ?? null,
      updated_by: params.actor,
    })
    .onConflictDoNothing({
      target: [
        items.item_network,
        items.item_domain,
        items.item_type,
        items.item_id,
      ],
    })
    .returning({
      itemNetwork: items.item_network,
      itemDomain: items.item_domain,
      itemType: items.item_type,
      itemId: items.item_id,
      // Callers need it to pick the create email copy (live vs complete-your-profile).
      lifecycleStatus: items.lifecycle_status,
    });

  if (result.length === 0) {
    throw new ItemServiceError(
      409,
      'ITEM_ALREADY_EXISTS',
      'An item with the same type and id already exists'
    );
  }
  await syncNamedContacts(
    exec,
    {
      itemId: result[0].itemId,
      itemNetwork: params.item_network,
      itemDomain: params.item_domain,
      ownerAccountId: params.created_by,
      state: submittedItemState,
      actor: params.actor,
    },
    params.log,
  );
  const subjectContact = params.subject_contact;
  const subjectIdentity = params.subject_identity;
  const subjectItem = {
    itemId: result[0].itemId,
    itemNetwork: params.item_network,
    itemDomain: params.item_domain,
    itemType: params.item_type,
    actor: params.actor,
  };
  if (params.subject_birth_year !== undefined && subjectIdentity !== undefined) {
    await exec.transaction((tx) =>
      linkSubjectIdentity(tx, {
        ...subjectItem,
        contactId: subjectIdentity.contactId,
        subjectIdentityId: subjectIdentity.identityId,
      }),
    );
  } else if (params.subject_birth_year !== undefined && subjectContact !== undefined) {
    await exec.transaction((tx) => addSubjectContact(tx, { ...subjectItem, value: subjectContact }));
  }
  return { ...result[0], blockedByLiveLimit: isBlockedOnlyByLiveLimit(classification) };
}

export interface UpdateItemInternalResult {
  row: {
    item_network: string;
    item_domain: string;
    item_type: string;
    item_id: string;
    item_instance_url: string;
    item_schema_url: string;
    item_state: unknown;
    item_private_state: string;
    item_locations: Array<{ lat: number; lng: number; label?: string }>;
    lifecycle_status: string;
    created_by: string;
    created_at: Date;
    updated_at: Date;
  };
  /** The live limit kept a profile that would have gone live in `draft`. */
  blockedByLiveLimit: boolean;
  /** Fields, locations or lifecycle status changed; false for a no-op save. */
  changed: boolean;
  /** What the save did to the profile's active verification record. */
  verificationEdit: EditCheckResult;
}

/** Whether a domain's configured gate set includes the `owner_required` gate. */
function gatesRequireOwner(gates: readonly GoLiveGate[]): boolean {
  return gates.includes('owner_required');
}

/**
 * The `owner_required` gate context for one profile write. Read-only: tagging
 * happens at the account level (`tagUserForDomain` /
 * `tagUserWithDefaultAggregator`) when the user's domain is decided.
 *
 * @returns undefined when the domain does not configure `owner_required` (the
 *   default), so this normally costs nothing.
 */
async function ownerGateContext(
  exec: DbOrTx,
  gates: readonly GoLiveGate[],
  ownerUserId: string,
  network: string,
  domain: string,
): Promise<OwnerGateContext | undefined> {
  if (!gatesRequireOwner(gates)) return undefined;
  return resolveOwnerGateContext(exec, ownerUserId, network, domain);
}

/**
 * The go-live gate set for a (network, domain), from the domain's
 * `go_live_required` config, or `DEFAULT_GO_LIVE_GATES` when unset. Callers
 * pass the result into `classify_item` and use it to decide whether the U18
 * guardian check applies (it is part of the `consent_required` gate).
 */
export async function resolveGoLiveGates(
  network: string,
  domain: string,
): Promise<readonly GoLiveGate[]> {
  const networkConfig = await getNetworkConfigById(network);
  const domainConfig = networkConfig.domains.find((d) => d.id === domain);
  let gates = domainConfig?.go_live_required ?? DEFAULT_GO_LIVE_GATES;
  // The U18 guardian check lives in `consent_required`, so a guardian-gated
  // domain always gets that gate: the age gate must never be droppable by config.
  if (domainConfig?.guardian_consent_required && !gates.includes('consent_required')) {
    gates = [...gates, 'consent_required'];
  }
  if (domainConfig?.profile_limits) {
    gates = [...gates, 'live_limit'];
  }
  return gates;
}

/**
 * Server-authoritative U18 go-live gate: true when an item must not go
 * `draft → live` because a guardian-gated domain lacks guardian consent. Used by
 * /consent/profile-accept promotion and item update; the create path applies
 * the same rule in _item_create's `resolveSelfConsentPromotes`. Fails closed:
 *
 *  - A minor's profile (`isMinorProfile`) needs an owner who may act as its
 *    guardian (`isEligibleGuardian`) and a `source='guardian'`
 *    profile_creation row on the item.
 *  - Otherwise the owner's age decides: null on a gated domain blocks (age
 *    capture is client-side, u18_precheck is a hint, not a control), and a
 *    minor owner needs the same guardian row.
 *
 * A proven adult's own profile, and any profile on a non-gated domain, is never blocked.
 */
export async function guardianGateBlocksGoLive(
  exec: DbOrTx,
  item: {
    item_network: string;
    item_domain: string;
    item_id: string;
    created_by: string;
    subject_birth_year: number | null;
  },
): Promise<boolean> {
  const networkConfig = await getNetworkConfigById(item.item_network);
  if (!guardianConsentRequired(networkConfig, item.item_domain)) return false;

  const owner = await findAccountById(item.created_by, exec);
  if (isMinorProfile(item)) {
    // The owner confirms for the minor, so they must be a known adult.
    if (!isEligibleGuardian(await readGuardianFacts(owner, exec))) return true;
  } else {
    if (owner?.age == null) return true;
    if (!isMinor(owner.age)) return false;
  }

  // By item, not by user: rows written before the guardian owned the profile
  // carry the ward's user id.
  const [guardianRow] = await exec
    .select({ id: consent_record.id })
    .from(consent_record)
    .where(
      and(
        eq(consent_record.level, 'item'),
        eq(consent_record.consentCategory, 'profile_creation'),
        eq(consent_record.itemId, item.item_id),
        eq(consent_record.source, 'guardian'),
      ),
    )
    .limit(1);
  return !guardianRow;
}

export interface PromotionResult {
  /** The profile flipped `draft → live`. */
  promoted: boolean;
  /** The live limit kept a profile that would have gone live in `draft`. */
  blockedByLiveLimit: boolean;
}

const NOT_PROMOTED: PromotionResult = { promoted: false, blockedByLiveLimit: false };

/**
 * Promote a `draft` profile to `live` after its owner accepts
 * `profile_creation` consent, re-running the write-path classifier so the
 * completeness rules stay in one place. `paused` is sticky and `live` needs no
 * change.
 *
 * The caller must already have recorded the consent row and verified ownership;
 * this only re-evaluates lifecycle.
 */
export async function promoteItemOnProfileConsent(
  exec: DbOrTx,
  itemId: string,
  actor: string,
): Promise<PromotionResult> {
  const [item] = await exec
    .select({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      item_schema_url: items.item_schema_url,
      item_state: items.item_state,
      item_private_state: items.item_private_state,
      lifecycle_status: items.lifecycle_status,
      created_by: items.created_by,
      subject_birth_year: items.subject_birth_year,
    })
    .from(items)
    .where(eq(items.item_id, itemId))
    .limit(1);

  if (item?.lifecycle_status !== 'draft') return NOT_PROMOTED;

  const itemSchema = await getOrFetchSchemaByUrl({
    schemaUrl: item.item_schema_url,
    network: item.item_network,
    domain: item.item_domain,
    itemType: item.item_type,
  });

  const priv =
    item.item_private_state === ''
      ? {}
      : (JSON.parse(
          decryptPiiBlob(item.item_private_state, getPiiKey())
        ) as Record<string, unknown>);
  const mergedFullState = mergeItemStateWithPrivate(
    item.item_state as Record<string, unknown>,
    priv
  );

  const goLiveGates = await resolveGoLiveGates(item.item_network, item.item_domain);
  const slot = await liveSlotForTransition(exec, goLiveGates, item, 'draft');
  if (slot.stale) return NOT_PROMOTED;
  // The caller recorded the consent row, so `consent_required` reduces to the
  // U18 guardian check (fail-closed for a gated minor or null age).
  const consentSatisfied = !(await guardianGateBlocksGoLive(exec, item));
  const classification = classify_item({
    schema: itemSchema as { required?: string[] },
    merged_state: mergedFullState,
    current_status: 'draft',
    consent_accepted: consentSatisfied,
    gates: goLiveGates,
    owner_context: await ownerGateContext(
      exec,
      goLiveGates,
      item.created_by,
      item.item_network,
      item.item_domain,
    ),
    live_slot_free: slot.liveSlotFree,
  });

  if (classification.lifecycle_status !== 'live') {
    return { promoted: false, blockedByLiveLimit: isBlockedOnlyByLiveLimit(classification) };
  }

  // Only from draft: retire takes no owner lock, and must not be undone here.
  const flipped = await exec
    .update(items)
    .set({ lifecycle_status: 'live', updated_at: sql`now()`, updated_by: actor, version: sql`${items.version} + 1` })
    .where(and(eq(items.item_id, itemId), eq(items.lifecycle_status, 'draft')))
    .returning({ item_id: items.item_id });
  return flipped.length > 0 ? { promoted: true, blockedByLiveLimit: false } : NOT_PROMOTED;
}

/** The item's current lifecycle status, or null when it no longer exists. */
export async function readLifecycleStatus(exec: DbOrTx, itemId: string): Promise<string | null> {
  const [row] = await exec
    .select({ lifecycle_status: items.lifecycle_status })
    .from(items)
    .where(eq(items.item_id, itemId))
    .limit(1);
  return row?.lifecycle_status ?? null;
}

export type LiveSlotForTransition =
  | { stale: true }
  | { stale: false; liveSlotFree: boolean | undefined };

/**
 * The `live_limit` context for a transition out of `expected`, re-checked under
 * the owner lock it takes: `stale` means another write moved the item on while
 * this one waited (a double submit, a retire, a pause). Shared by every path
 * that can make an existing profile live: edit, consent promotion, unpause.
 */
export async function liveSlotForTransition(
  exec: DbOrTx,
  gates: readonly GoLiveGate[],
  item: ProfileScope & { item_id: string },
  expected: string,
): Promise<LiveSlotForTransition> {
  const liveSlotFree = await resolveLiveSlotFree(exec, gates, item);
  if (liveSlotFree !== undefined && (await readLifecycleStatus(exec, item.item_id)) !== expected) {
    return { stale: true };
  }
  return { stale: false, liveSlotFree };
}

export interface GuardianConsentVersions {
  profile_creation: number;
  terms: number;
  privacy: number;
  guardian_declaration: number;
}

/**
 * Record the guardian's consent on a minor's profile (#1095) and promote it
 * live in one step: `profile_creation` plus item-level U18 `terms`, `privacy`
 * and `guardian_declaration`, all `source='guardian'`, keyed on the owner (the
 * guardian). Shared by the profile-consent verify and finalize handlers.
 */
export async function recordGuardianProfileConsentAndPromote(
  tx: DbOrTx,
  args: {
    userId: string;
    itemId: string;
    network: string;
    brand?: string | null;
    versions: GuardianConsentVersions;
    actor: string;
  },
): Promise<PromotionResult> {
  const acceptedAt = new Date();
  await tx.insert(consent_record).values(
    (['terms', 'privacy', 'guardian_declaration'] as const).map((category) =>
      guardianItemDocumentRow({ ...args, category, documentVersion: args.versions[category], acceptedAt }),
    ),
  );
  const documentVersion = args.versions.profile_creation;
  await tx
    .insert(consent_record)
    .values(guardianProfileConsentRow({ ...args, documentVersion, acceptedAt }))
    // Adds a source='guardian' row beside the ward's own source='profile' row.
    // A repeat guardian acceptance for the same item updates in place.
    .onConflictDoUpdate({
      target: [consent_record.userId, consent_record.itemId, consent_record.source],
      targetWhere: sql`level = 'item' AND consent_category = 'profile_creation'`,
      set: {
        documentVersion,
        acceptedAt,
        metadata: { variant: 'u18' } as Record<string, unknown>,
      },
    });
  return promoteItemOnProfileConsent(tx, args.itemId, args.actor);
}

/** The existing-item fields `updateItemInternal`'s state/location helpers read. */
interface ExistingItemForUpdate {
  item_id: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  item_schema_url: string | null;
  item_state: unknown;
  item_private_state: string;
  lifecycle_status: string;
  created_by: string;
  subject_birth_year: number | null;
  item_locations: unknown;
}

/**
 * Computes the `item_state` / `item_private_state` / `lifecycle_status` writes
 * for a state-changing update: decrypt + merge the prior state, validate,
 * enforce the live latch, split private fields, and re-classify go-live
 * (guardian-aware consent folded in).
 *
 * @returns The merged full state + whether the primary address changed (for
 *          downstream location resolution) and the column writes to apply.
 * @throws {ItemServiceError} 400 INVALID_ITEM_STATE / 409 REQUIRED_FIELD_LOCKED_WHILE_LIVE.
 */
function computeItemStateUpdate(
  existingItem: ExistingItemForUpdate,
  itemSchema: Awaited<ReturnType<typeof getOrFetchSchemaByUrl>>,
  bodyState: Record<string, unknown>,
): {
  mergedFullState: Record<string, unknown>;
  addressChanged: boolean;
  writes: { item_state: unknown; item_private_state: string };
  stateChanged: boolean;
} {
  const priorPrivate =
    existingItem.item_private_state === ''
      ? {}
      : (JSON.parse(decryptPiiBlob(existingItem.item_private_state, getPiiKey())) as Record<
          string,
          unknown
        >);
  const priorFullState = mergeItemStateWithPrivate(
    existingItem.item_state as Record<string, unknown>,
    priorPrivate,
  );
  const mergedFullState = { ...priorFullState, ...bodyState };
  const addressChanged = primaryAddressChanged(
    itemSchema as Record<string, unknown>,
    bodyState,
    priorFullState,
  );

  const requiredKeys = Array.isArray((itemSchema as { required?: unknown }).required)
    ? ((itemSchema as { required?: string[] }).required as string[])
    : [];

  try {
    validateAgainstJsonSchema(itemSchema, mergedFullState, 'item_state', {
      allowAdditionalProperties: apiConfig.allow_extra_schema_data,
      ignoredKeys: requiredKeys,
    });
  } catch (err) {
    throw invalidItemStateError(err);
  }

  // Live latch: a live profile must stay complete, so an edit that empties a
  // required field is rejected (docs/superpowers/specs/2026-06-10-live-latch-design.md).
  const unpopulatedRequired = requiredKeys.filter((k) => !is_populated(mergedFullState[k]));
  if (unpopulatedRequired.length > 0 && existingItem.lifecycle_status === 'live') {
    throw new ItemServiceError(
      409,
      'REQUIRED_FIELD_LOCKED_WHILE_LIVE',
      `Required field(s) must stay populated on a live profile: ${unpopulatedRequired.join(', ')}; pause it first`,
    );
  }

  const split = splitItemStateByPrivacy(itemSchema, mergedFullState);
  const masked = maskPrivateState(itemSchema, split.privateState);
  const item_state = mergeMasksIntoPublic(split.publicState, masked);
  const item_private_state =
    Object.keys(split.privateState).length === 0
      ? ''
      : encryptPiiBlob(JSON.stringify(split.privateState), getPiiKey());

  return {
    mergedFullState,
    addressChanged,
    writes: { item_state, item_private_state },
    stateChanged: !isDeepStrictEqual(priorFullState, mergedFullState),
  };
}

/** 412 for an If-Match write whose row version moved on (a race included). */
export function versionMismatchError(): ItemServiceError {
  return new ItemServiceError(412, 'VERSION_MISMATCH', 'This profile changed since it was read. Reload it and try again.');
}

/** 409 for an edit whose item moved on (retire, pause, go-live) while it was being saved. */
function itemChangedError(): ItemServiceError {
  return new ItemServiceError(
    409,
    'ITEM_CHANGED',
    'This profile changed while it was being saved. Reload it and try again.',
  );
}

/**
 * Re-classify go-live for an edit, over the merged post-write state. Runs after
 * any geocoding, so the owner lock `live_limit` takes is held only for the write.
 */
async function classifyStateUpdate(
  exec: DbOrTx,
  existingItem: ExistingItemForUpdate,
  itemSchema: Awaited<ReturnType<typeof getOrFetchSchemaByUrl>>,
  mergedFullState: Record<string, unknown>,
): Promise<{ lifecycle_status: string; blockedByLiveLimit: boolean }> {
  const goLiveGates = await resolveGoLiveGates(existingItem.item_network, existingItem.item_domain);
  // Only a draft can be held by `live_limit`: it passes for an already-live item
  // and `paused` is sticky, so the lock and count are skipped for most edits.
  let liveSlotFree: boolean | undefined;
  if (existingItem.lifecycle_status === 'draft') {
    const slot = await liveSlotForTransition(exec, goLiveGates, existingItem, 'draft');
    if (slot.stale) throw itemChangedError();
    liveSlotFree = slot.liveSlotFree;
  }
  // `consent_required` folds in the U18 guardian check so a minor's self-consent
  // row can't flip the item live (the classifier just evaluates configured gates).
  const consentSatisfied =
    (await hasAcceptedProfileConsent(exec, existingItem.item_id)) &&
    !(await guardianGateBlocksGoLive(exec, existingItem));
  const classification = classify_item({
    schema: itemSchema as { required?: string[] },
    merged_state: mergedFullState,
    current_status: existingItem.lifecycle_status as 'draft' | 'live' | 'paused',
    consent_accepted: consentSatisfied,
    gates: goLiveGates,
    // Only needed for a draft: `owner_required` passes for an already-live item
    // and `paused` is sticky, so the lookup is skipped for most edits.
    owner_context:
      existingItem.lifecycle_status === 'draft'
        ? await ownerGateContext(
            exec,
            goLiveGates,
            existingItem.created_by,
            existingItem.item_network,
            existingItem.item_domain,
          )
        : undefined,
    live_slot_free: liveSlotFree,
  });

  return {
    lifecycle_status: classification.lifecycle_status,
    blockedByLiveLimit: isBlockedOnlyByLiveLimit(classification),
  };
}

/**
 * Resolves the `item_locations` write for an update, in precedence order:
 * explicit non-empty client coords win (re-jitter unless echoed back); else an
 * edited primary address re-geocodes (blank → wipe, geocode hit → store,
 * geocode miss → keep existing); else leave unchanged.
 *
 * @returns The locations to write, or `undefined` to leave them unchanged.
 */
async function resolveLocationUpdate(
  existingItem: ExistingItemForUpdate,
  itemSchema: Awaited<ReturnType<typeof getOrFetchSchemaByUrl>>,
  bodyLocations: ItemLocation[] | undefined,
  mergedFullState: Record<string, unknown>,
  addressChanged: boolean,
): Promise<ItemLocation[] | undefined> {
  const providedCoords =
    Array.isArray(bodyLocations) && bodyLocations.length > 0 ? bodyLocations : null;
  if (providedCoords) {
    const stored = (existingItem.item_locations ?? []) as ItemLocation[];
    // Echoed-back stored coordinates are not re-checked, so an unrelated edit
    // never fails on a point stored before the country restriction applied.
    if (sameLocations(providedCoords, stored)) return stored;
    await assertSuppliedLocationsInCountry(providedCoords);
    return locationsForStorage(providedCoords, itemSchema as Record<string, unknown>);
  }
  if (addressChanged) {
    if (isPrimaryAddressBlank(itemSchema as Record<string, unknown>, mergedFullState)) {
      return [];
    }
    const geocoded = await geocodeLocationsFromState(
      itemSchema as Record<string, unknown>,
      mergedFullState,
    );
    if (geocoded.length > 0) {
      return locationsForStorage(geocoded, itemSchema as Record<string, unknown>);
    }
  }
  return undefined;
}

/**
 * Reads the row an edit applies to and refuses one that is missing, at
 * another version than the If-Match one, or retired.
 */
async function readEditableItem(
  exec: DbOrTx,
  ownershipFilter: SQL | undefined,
  expectedVersion: number | undefined,
) {
  const [existingItem] = await exec
    .select({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      item_schema_url: items.item_schema_url,
      item_state: items.item_state,
      item_private_state: items.item_private_state,
      lifecycle_status: items.lifecycle_status,
      created_by: items.created_by,
      subject_birth_year: items.subject_birth_year,
      item_locations: items.item_locations,
      version: items.version,
    })
    .from(items)
    .where(ownershipFilter)
    .limit(1);

  if (!existingItem) {
    throw new ItemServiceError(
      404,
      'ITEM_NOT_FOUND_OR_FORBIDDEN',
      'Item not found or does not belong to the authenticated user'
    );
  }

  if (expectedVersion !== undefined && existingItem.version !== expectedVersion) {
    throw versionMismatchError();
  }

  // Retire wiped this row's PII and is terminal. The owner still owns the row,
  // so without this a PATCH would re-introduce the PII retire erased.
  if (existingItem.lifecycle_status === 'retired') {
    throw new ItemServiceError(
      409,
      'ITEM_RETIRED',
      'This profile is retired and can no longer be edited',
    );
  }

  return existingItem;
}

export async function updateItemInternal(
  exec: DbOrTx,
  itemId: string,
  callerId: string,
  isAdmin: boolean,
  body: UpdateItemServiceBody,
  // `expectedVersion`: the write lands only on that row version (If-Match),
  // else 412 VERSION_MISMATCH.
  options: { actor: string; log?: ContactSyncLog; expectedVersion?: number },
): Promise<UpdateItemInternalResult> {
  const ownershipFilter = isAdmin
    ? eq(items.item_id, itemId)
    : and(eq(items.item_id, itemId), eq(items.created_by, callerId));
  const { expectedVersion } = options;
  const writeFilter =
    expectedVersion === undefined ? ownershipFilter : and(ownershipFilter, eq(items.version, expectedVersion));

  const updateValues: Record<string, unknown> = {
    updated_at: sql`now()`,
    updated_by: options.actor,
    version: sql`${items.version} + 1`,
  };
  let blockedByLiveLimit = false;
  let changed = false;
  // Set once the item was read: the write below only lands if it is still in
  // that status, so a retire, pause or go-live committed meanwhile is never
  // overwritten (a retire's scrubbed PII must not come back).
  let expectedStatus: string | undefined;
  let reclassify: ((tx: DbOrTx) => Promise<void>) | undefined;
  let verificationState: Record<string, unknown> | undefined;
  let verificationEdit: EditCheckResult = 'none';
  let contactSync: ((tx: DbOrTx) => Promise<void>) | undefined;

  // The schema is needed to merge/validate state, classify lifecycle, and
  // jitter a private location field.
  if (body.item_state !== undefined || body.item_locations !== undefined) {
    const existingItem = await readEditableItem(exec, ownershipFilter, expectedVersion);

    const itemSchema = await getOrFetchSchemaByUrl({
      schemaUrl: existingItem.item_schema_url,
      network: existingItem.item_network,
      domain: existingItem.item_domain,
      itemType: existingItem.item_type,
    });

    // Populated only when item_state is part of this update.
    let mergedFullState: Record<string, unknown> = {};
    let addressChanged = false;

    if (body.item_state) {
      const stateUpdate = computeItemStateUpdate(
        existingItem,
        itemSchema,
        body.item_state,
      );
      mergedFullState = stateUpdate.mergedFullState;
      addressChanged = stateUpdate.addressChanged;
      changed = stateUpdate.stateChanged;
      Object.assign(updateValues, stateUpdate.writes);
    }

    // Runs after the state merge; `undefined` leaves item_locations unchanged.
    const locationUpdate = await resolveLocationUpdate(
      existingItem,
      itemSchema,
      body.item_locations,
      mergedFullState,
      addressChanged,
    );
    if (locationUpdate !== undefined) {
      updateValues.item_locations = locationUpdate;
      changed ||= !sameLocations(
        (existingItem.item_locations as ItemLocation[] | null) ?? [],
        locationUpdate,
      );
    }

    expectedStatus = existingItem.lifecycle_status;
    if (body.item_state) {
      const state = mergedFullState;
      verificationState = state;
      reclassify = async (tx) => {
        const lifecycle = await classifyStateUpdate(tx, existingItem, itemSchema, state);
        updateValues.lifecycle_status = lifecycle.lifecycle_status;
        blockedByLiveLimit = lifecycle.blockedByLiveLimit;
        changed ||= lifecycle.lifecycle_status !== existingItem.lifecycle_status;
      };
      const delta = body.item_state;
      contactSync = (tx) =>
        syncNamedContacts(
          tx,
          {
            itemId: existingItem.item_id,
            itemNetwork: existingItem.item_network,
            itemDomain: existingItem.item_domain,
            ownerAccountId: existingItem.created_by,
            state,
            actor: options.actor,
            delta,
          },
          options.log,
        );
    }
  }

  // Lock, classify and write in one short transaction (a savepoint when the
  // caller already holds one), after the schema fetch and geocoding above, so
  // no connection or owner lock is held across those external calls.
  const updateResult = await exec.transaction(async (tx) => {
    if (reclassify) await reclassify(tx);
    const written = await writeItemUpdate(tx, updateValues, writeFilter, expectedStatus);
    const savedRow = written[0];
    if (savedRow && contactSync) await contactSync(tx);
    if (savedRow && verificationState) {
      verificationEdit = await applyVerificationEditCheck(
        tx,
        { network: savedRow.item_network, domain: savedRow.item_domain, itemType: savedRow.item_type, itemId: savedRow.item_id },
        verificationState,
        options.actor,
      );
    }
    return written;
  });

  if (updateResult.length === 0) {
    if (expectedVersion !== undefined) throw versionMismatchError();
    throw expectedStatus
      ? itemChangedError()
      : new ItemServiceError(
          404,
          'ITEM_NOT_FOUND_OR_FORBIDDEN',
          'Item not found or does not belong to the authenticated user',
        );
  }
  const row = updateResult[0];

  return { row, blockedByLiveLimit, changed, verificationEdit };
}

/** The edit's column write, only from `expectedStatus` when the item was read first. */
function writeItemUpdate(
  exec: DbOrTx,
  updateValues: Record<string, unknown>,
  ownershipFilter: SQL | undefined,
  expectedStatus: string | undefined,
) {
  return exec
    .update(items)
    .set(updateValues)
    .where(
      expectedStatus ? and(ownershipFilter, eq(items.lifecycle_status, expectedStatus)) : ownershipFilter,
    )
    .returning({
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      item_id: items.item_id,
      item_instance_url: items.item_instance_url,
      item_schema_url: items.item_schema_url,
      item_state: items.item_state,
      item_private_state: items.item_private_state,
      item_locations: items.item_locations,
      lifecycle_status: items.lifecycle_status,
      created_by: items.created_by,
      created_at: items.created_at,
      updated_at: items.updated_at,
    });
}

/**
 * Onboarding wrapper around `createItemInternal` for
 * POST /api/v1/admin/participant, so participant profiles get the same
 * validation, profile limits and URL generation as POST /items. The participant
 * (`user_id`) owns the created item.
 */
import {
  assertSuppliedLocationsInCountry,
  createItemInternal,
  type DbOrTx,
  type ContactSyncLog,
  type ItemLocation,
} from '@/services/item_service';
import type { AddedContactLink } from '@/services/items/profile_contacts';
import { resolveLocationsForCreate } from '@/services/geocoding/resolve_locations_for_create';
import type { Custodian } from '@/services/authz/profile_reach';

export interface CreateProfileItemInput {
  /** The caller's transaction, so the item insert is atomic with the user insert. */
  tx: DbOrTx;

  user_id: string;
  network: string; // e.g. 'blue_dot'
  domain: string; // e.g. 'seeker'
  item_type: string; // e.g. 'profile_1.0'
  payload: Record<string, unknown>;

  /**
   * Coordinates the caller already resolved for this item (e.g. the address
   * the participant picked from an autocomplete on the aggregator's
   * registration form). Non-empty: used instead of geocoding the address text
   * in `payload`. Absent/empty: geocoded server-side. Either way a private
   * location field is jittered in `createItemInternal`, so an exact private
   * address is never persisted.
   */
  item_locations?: ItemLocation[];
  /** The partner's batch id (a bulk upload) this profile comes from. */
  source_id?: string;
  /** `updated_by` identity of the caller that onboards this participant. */
  actor: string;
  /** Who looks after the new profile; without one, the inherit rule applies. */
  custodian?: Custodian;
  /** Request logger for a named-contact value that could not be used. */
  log?: ContactSyncLog;
}

export interface CreateProfileItemResult {
  item_id: string;
  /** The live limit kept a profile that would have gone live in `draft`. */
  blockedByLiveLimit: boolean;
  /** Named contacts linked to the new profile, to be told after the caller's transaction commits. */
  contactsAdded: AddedContactLink[];
}

export const create_profile_item = async (
  input: CreateProfileItemInput,
): Promise<CreateProfileItemResult> => {
  // Caller-resolved coordinates skip the geocoder, so they are checked against
  // the configured country here (throws LOCATION_OUTSIDE_COUNTRY, a 400).
  await assertSuppliedLocationsInCountry(input.item_locations);
  const item_locations = await resolveLocationsForCreate({
    item_network: input.network,
    item_domain: input.domain,
    item_type: input.item_type,
    item_state: input.payload,
    provided: input.item_locations,
  });

  const result = await createItemInternal(input.tx, {
    item_network: input.network,
    item_domain: input.domain,
    item_type: input.item_type,
    item_state: input.payload,
    item_locations,
    created_by: input.user_id,
    source_id: input.source_id,
    actor: input.actor,
    custodian: input.custodian,
    log: input.log,
  });

  return { item_id: result.itemId, blockedByLiveLimit: result.blockedByLiveLimit, contactsAdded: result.contactsAdded };
};

import type {
  NetworkConfigDocument,
  VoiceProfileAbility,
  VoiceProfileNeed,
  VoiceStartableAction,
} from '@dpg/schemas';
import { is_populated } from '@/services/metrics/profile_completion';
import { guardianConsentRequired } from '@/services/minor';
import type { VoiceProfile } from './voice_caller';

/** What is on file for the two people a profile can involve. */
export interface VoiceStanding {
  caller: { has_age: boolean; terms_current: boolean };
  owner: { has_age: boolean; consent_withdrawn: boolean };
  profile_consent_withdrawn: boolean;
}

/**
 * What stops the caller acting on this profile's requests at all. A named
 * contact needs an age and accepted terms of their own (#1250), and what only
 * the owner can fix is never asked of them.
 */
export function partyNeeds(
  config: NetworkConfigDocument,
  profile: VoiceProfile,
  { caller, owner }: VoiceStanding,
): VoiceProfileNeed[] {
  // As the guardian gate has it: an owner of unknown age may be a minor.
  const ownerAgeMissing = guardianConsentRequired(config, profile.item_domain) && !owner.has_age;
  if (profile.relation === 'owner') return ownerAgeMissing ? ['AGE_REQUIRED'] : [];
  return [
    ...(caller.has_age ? [] : (['AGE_REQUIRED'] as const)),
    ...(caller.terms_current ? [] : (['CONSENT_REQUIRED'] as const)),
    ...(ownerAgeMissing ? (['OWNER_ACTION_NEEDED'] as const) : []),
  ];
}

/** What stops the caller starting or answering a request from this profile. */
export function requestNeeds(
  config: NetworkConfigDocument,
  profile: VoiceProfile,
  standing: VoiceStanding,
): VoiceProfileNeed[] {
  const needs = partyNeeds(config, profile, standing);
  if (standing.owner.consent_withdrawn) {
    needs.push(profile.relation === 'owner' ? 'CONSENT_REQUIRED' : 'OWNER_ACTION_NEEDED');
  }
  if (profile.lifecycle_status !== 'live') needs.push('PROFILE_NOT_LIVE');
  return [...new Set(needs)];
}

/** What the caller can do with the profile now. */
export function profileAbilities(
  config: NetworkConfigDocument,
  profile: VoiceProfile,
  standing: VoiceStanding,
): VoiceProfileAbility[] {
  const withdrawn = standing.owner.consent_withdrawn;
  const can: VoiceProfileAbility[] = [];
  if (profile.relation === 'owner' && !withdrawn) can.push('edit');
  if (profile.lifecycle_status === 'live' && config.pause_enabled) can.push('pause');
  if (profile.lifecycle_status === 'paused' && !withdrawn && !standing.profile_consent_withdrawn) can.push('unpause');
  if (requestNeeds(config, profile, standing).length === 0) {
    if (startableActions(config, profile).length > 0) can.push('start_request');
    can.push('answer_request');
  }
  return can;
}

/** Required fields the profile does not have, which keep it a draft. */
export function missingFields(
  config: NetworkConfigDocument,
  profile: Pick<VoiceProfile, 'item_domain' | 'item_type' | 'lifecycle_status'>,
  state: Record<string, unknown>,
): string[] {
  if (profile.lifecycle_status !== 'draft') return [];
  const schema = config.domains.find((d) => d.id === profile.item_domain)?.item_schemas[profile.item_type];
  const required: unknown[] = Array.isArray(schema?.required) ? schema.required : [];
  return required.filter((field) => typeof field === 'string').filter((field) => !is_populated(state[field]));
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The fields of a requirement schema, flat enough for a bot to ask for one by one. */
function askedFields(schema: Record<string, unknown>): VoiceStartableAction['fields'] {
  const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(isRecord(schema.properties) ? schema.properties : {}).map(([name, raw]) => {
    const field = isRecord(raw) ? raw : {};
    return {
      name,
      type: text(field.type),
      format: text(field.format),
      options: Array.isArray(field.enum) ? field.enum.map(String) : undefined,
      required: required.includes(name),
    };
  });
}

/** The kinds of request a profile can start, and the fields each one asks for. */
export function startableActions(
  config: NetworkConfigDocument,
  profile: Pick<VoiceProfile, 'item_network' | 'item_domain' | 'item_type'>,
): VoiceStartableAction[] {
  return Object.entries(config.actions).flatMap(([action_type, action]) =>
    action.interactions
      .filter(
        (i) =>
          (i.from_network ?? config.id) === profile.item_network &&
          i.from_domain === profile.item_domain &&
          (i.from_items.length === 0 || i.from_items.includes(profile.item_type)),
      )
      .map((i) => ({
        action_type,
        to_network: i.to_network ?? config.id,
        to_domain: i.to_domain,
        shares_contact: i.reveals_pii_on_status.length > 0,
        fields: askedFields(i.requirement_schema),
      })),
  );
}

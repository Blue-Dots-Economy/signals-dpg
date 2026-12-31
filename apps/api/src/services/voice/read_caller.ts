import { inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { items } from '@dpg/database';
import { VOICE_RESULTS_DEFAULT } from '@dpg/schemas';
import type {
  NetworkConfigDocument,
  ReadVoiceCallerQuery,
  VoiceCallerData,
  VoiceCallerRequest,
  VoiceProfileData,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { users } from '@api/db/postgres/schema';
import { servedNetworks } from '@/routes/v1/admin/_participant_items';
import { readContact } from '@/services/accounts/account_store';
import { accountConsentWithdrawn } from '@/services/consent/account_consent_gate';
import { currentChecker, latestAccountConsent, latestProfileConsent } from '@/services/consent/latest_consent';
import type { ActionViewRow } from '@/services/actions/action_view';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import { memoizeNetworkConfigs } from '@/utils/network_config_memo';
import { describeRequests, readRequestRows } from './caller_requests';
import { searchableWords, withoutContactFields } from './profile_details';
import { missingFields, profileAbilities, requestNeeds, startableActions, type VoiceStanding } from './profile_rules';
import { matchesFor } from './search_listings';
import { findVoiceProfile, listVoiceProfiles, type VoiceCaller, type VoiceProfile } from './voice_caller';

/** Everything a bot needs at the start of a call, and what the caller may do next. */
export async function readVoiceCaller(
  caller: VoiceCaller,
  query: Pick<ReadVoiceCallerQuery, 'include' | 'fields' | 'limit'>,
  log: FastifyBaseLogger,
): Promise<VoiceCallerData> {
  const configOf = memoizeNetworkConfigs((err, network) =>
    log.warn({ err, network }, 'network config unavailable for a voice caller'),
  );
  const [person, all] = await Promise.all([readPerson(caller.account_id), listVoiceProfiles(caller)]);
  const byId = new Map(all.map((profile) => [profile.item_id, profile]));
  const listed = all.slice(0, query.limit);
  const include = new Set(query.include?.split(','));
  const requests =
    include.has('requests') ? await readRequestRows([...byId.keys()], query.limit, configOf) : undefined;

  const involved = [
    ...new Set([
      ...listed,
      ...(requests?.rows ?? []).flatMap((row) => byId.get(row.target_item_id) ?? byId.get(row.source_item_id) ?? []),
    ]),
  ];
  const standingOf = await readStandings(involved, person);

  const profiles = await describeProfiles(listed, standingOf, configOf, query.fields, log);
  const matchFor = listed.find((_, i) => profiles[i]?.can.includes('start_request'));
  return {
    caller: { has_account: caller.account_id !== null, name: person.name, has_age: person.has_age, consents: person.consents },
    profiles,
    more_profiles: all.length > listed.length,
    ...(requests && {
      requests: await describeRequests(requests.rows, byId, standingOf, configOf, log),
      more_requests: requests.more,
    }),
    ...(include.has('matches') && {
      matches: matchFor ? await matchesFor(caller, matchFor, query.limit, configOf, log) : [],
    }),
  };
}

/** One of the caller's profiles as it is now, or null when it is no longer theirs. */
export async function readVoiceProfile(
  caller: VoiceCaller,
  itemId: string,
  query: { matches?: boolean; fields?: string; limit?: number },
  log: FastifyBaseLogger,
): Promise<Omit<VoiceProfileData, 'message'> | null> {
  const configOf = memoizeNetworkConfigs((err, network) =>
    log.warn({ err, network }, 'network config unavailable for a voice profile'),
  );
  const [person, found] = await Promise.all([readPerson(caller.account_id), findVoiceProfile(caller, itemId)]);
  if (found === null) return null;
  const standingOf = await readStandings([found], person);
  const [profile] = await describeProfiles([found], standingOf, configOf, undefined, log);
  if (!profile) return null;
  const config = await configOf(found.item_network);
  const words = config ? searchableWords(config, found, profile.details) : undefined;
  const wanted = query.fields?.split(',').map((f) => f.trim());
  return {
    profile: wanted
      ? { ...profile, details: Object.fromEntries(Object.entries(profile.details).filter(([f]) => wanted.includes(f))) }
      : profile,
    ...(query.matches && {
      matches: profile.can.includes('start_request')
        ? await matchesFor(caller, found, query.limit ?? VOICE_RESULTS_DEFAULT, configOf, log, words)
        : [],
    }),
  };
}

/** One request on the caller's profile, as `GET /caller` lists it. */
export async function readVoiceRequest(
  caller: VoiceCaller,
  profile: VoiceProfile,
  row: ActionViewRow,
  log: FastifyBaseLogger,
): Promise<VoiceCallerRequest> {
  const configOf = memoizeNetworkConfigs((err, network) =>
    log.warn({ err, network }, 'network config unavailable for a voice request'),
  );
  const standingOf = await readStandings([profile], await readPerson(caller.account_id));
  const [request] = await describeRequests([row], new Map([[profile.item_id, profile]]), standingOf, configOf, log);
  if (!request) throw new Error('a voice request is not on the profile it was read for');
  return request;
}

/** What is on file for the caller and the owner of this profile. */
export async function readStanding(caller: VoiceCaller, profile: VoiceProfile): Promise<VoiceStanding> {
  const standingOf = await readStandings([profile], await readPerson(caller.account_id));
  return standingOf(profile);
}

type Person = Omit<VoiceCallerData['caller'], 'has_account'>;

async function readPerson(accountId: string | null): Promise<Person> {
  const [contact, ages, consent] =
    accountId === null
      ? [null, new Map<string, number | null>(), []]
      : await Promise.all([readContact(accountId), readAges([accountId]), latestAccountConsent(accountId)]);
  // The latest row of a category decides, so a withdrawal counts.
  const isCurrent = (network: string, category: string) =>
    consent.find((r) => r.network === network && r.category === category)?.is_current ?? false;
  return {
    name: contact?.name ?? null,
    has_age: accountId !== null && ages.get(accountId) != null,
    consents: servedNetworks().map((network) => ({
      network,
      platform_terms: isCurrent(network, 'platform_terms'),
      privacy: isCurrent(network, 'privacy'),
    })),
  };
}

async function readAges(accountIds: string[]): Promise<Map<string, number | null>> {
  if (accountIds.length === 0) return new Map();
  const rows = await db.select({ id: users.id, age: users.age }).from(users).where(inArray(users.id, accountIds));
  return new Map(rows.map((row) => [row.id, row.age]));
}

type StandingReader = (profile: VoiceProfile) => Promise<VoiceStanding>;

/** Ages and consents of everyone involved, each read once. */
async function readStandings(profiles: VoiceProfile[], person: Person): Promise<StandingReader> {
  const [ages, profileConsent] = await Promise.all([
    readAges([...new Set(profiles.map((p) => p.owner_id))]),
    latestProfileConsent(profiles.map((p) => p.item_id)),
  ]);
  const withdrawals = new Map<string, Promise<boolean>>();
  const withdrawn = (ownerId: string, network: string) => {
    const key = `${ownerId}|${network}`;
    const read = withdrawals.get(key) ?? accountConsentWithdrawn(ownerId, network);
    withdrawals.set(key, read);
    return read;
  };
  return async (profile) => {
    const terms = person.consents.find((c) => c.network === profile.item_network);
    return {
      caller: { has_age: person.has_age, terms_current: terms !== undefined && terms.platform_terms && terms.privacy },
      owner: {
        has_age: ages.get(profile.owner_id) != null,
        consent_withdrawn: await withdrawn(profile.owner_id, profile.item_network),
      },
      profile_consent_withdrawn: profileConsent.get(profile.item_id)?.decision === 'withdrawn',
    };
  };
}

async function describeProfiles(
  profiles: VoiceProfile[],
  standingOf: StandingReader,
  configOf: (network: string) => Promise<NetworkConfigDocument | null>,
  fields: string | undefined,
  log: FastifyBaseLogger,
): Promise<VoiceCallerData['profiles']> {
  if (profiles.length === 0) return [];
  const ids = profiles.map((p) => p.item_id);
  const [rows, consents] = await Promise.all([
    db
      .select({ item_id: items.item_id, item_state: items.item_state, item_private_state: items.item_private_state })
      .from(items)
      .where(inArray(items.item_id, ids)),
    latestProfileConsent(ids),
  ]);
  const states = new Map(rows.map((row) => [row.item_id, row]));
  const wanted = fields === undefined ? null : new Set(fields.split(',').map((f) => f.trim()));
  const isCurrent = currentChecker();

  return Promise.all(
    profiles.map(async (profile) => {
      const [config, standing] = await Promise.all([configOf(profile.item_network), standingOf(profile)]);
      const consent = consents.get(profile.item_id);
      const state = states.get(profile.item_id);
      // Without the network's rules, contact fields cannot be told apart and nothing can be promised.
      const full = state ? readState(state, log) : {};
      const details = config ? withoutContactFields(config, profile.item_domain, full) : {};
      return {
        item_id: profile.item_id,
        network: profile.item_network,
        domain: profile.item_domain,
        item_type: profile.item_type,
        relation: profile.relation,
        status: profile.lifecycle_status,
        consent_given: consent !== undefined && (await isCurrent(consent, true)),
        details: wanted ? Object.fromEntries(Object.entries(details).filter(([field]) => wanted.has(field))) : details,
        can: config ? profileAbilities(config, profile, standing) : [],
        needs: config ? requestNeeds(config, profile, standing) : [],
        missing_fields: config ? missingFields(config, profile, full) : [],
        actions: config ? startableActions(config, profile) : [],
      };
    }),
  );
}

type StateRow = Pick<typeof items.$inferSelect, 'item_id' | 'item_state' | 'item_private_state'>;

/** The profile with its private fields, or with them still hidden when they cannot be read. */
function readState(row: StateRow, log: FastifyBaseLogger): Record<string, unknown> {
  const item_state = { ...(row.item_state ?? {}) };
  try {
    return decryptItemPrivate({ item_state, item_private_state: row.item_private_state }).mergedState;
  } catch (err) {
    log.error({ err, item_id: row.item_id }, 'private profile fields could not be read for a voice caller');
    return item_state;
  }
}

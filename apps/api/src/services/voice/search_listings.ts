import { and, inArray, notInArray, or } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { item_actions } from '@dpg/database';
import {
  DiscoverItemsBodySchema,
  type NetworkConfigDocument,
  type SearchVoiceListingsBody,
  type VoiceListing,
  type VoiceMatches,
  type VoiceSearchData,
} from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { apiConfig } from '@/config';
import { terminalStatuses } from '@/services/action_pair_cap';
import { discoverItems } from '@/services/discover_items';
import { resolveTextSearchFields } from '@/utils/facet_guard';
import type { VoiceRefusal } from '@/utils/voice_answer';
import { withoutContactFields } from './profile_details';
import { listVoiceProfiles, type VoiceCaller, type VoiceProfile } from './voice_caller';

type ConfigReader = (network: string) => Promise<NetworkConfigDocument | null>;

/** One kind of listing that can be searched. */
export interface ListingKind {
  network: string;
  domain: string;
  item_type: string;
}

const PAGE = 50;
const MAX_PAGES = 4;

/** The kinds this instance serves, or only those the profile can start a request with. */
export async function listingKinds(configOf: ConfigReader, profile: VoiceProfile | null): Promise<ListingKind[]> {
  const served = await Promise.all(
    apiConfig.served_domains.map(async ({ network, domain }) => {
      const config = await configOf(network);
      const types = Object.keys(config?.domains.find((d) => d.id === domain)?.item_schemas ?? {});
      return types.map((item_type) => ({ network, domain, item_type }));
    }),
  );
  const kinds = served.flat();
  if (profile === null) return kinds;

  const config = await configOf(profile.item_network);
  const reachable = Object.values(config?.actions ?? {})
    .flatMap((action) => action.interactions)
    .filter(
      (i) =>
        (i.from_network ?? config?.id) === profile.item_network &&
        i.from_domain === profile.item_domain &&
        (i.from_items.length === 0 || i.from_items.includes(profile.item_type)),
    );
  return kinds.filter((kind) =>
    reachable.some(
      (i) =>
        (i.to_network ?? config?.id) === kind.network &&
        i.to_domain === kind.domain &&
        (i.to_items.length === 0 || i.to_items.includes(kind.item_type)),
    ),
  );
}

/** The one kind the bot means, or a refusal that lists what it can choose from. */
export function chooseKind(
  kinds: ListingKind[],
  asked: Pick<SearchVoiceListingsBody, 'network' | 'domain' | 'item_type'>,
): ListingKind | VoiceRefusal {
  const fitting = kinds.filter(
    (kind) =>
      (asked.network ?? kind.network) === kind.network &&
      (asked.domain ?? kind.domain) === kind.domain &&
      (asked.item_type ?? kind.item_type) === kind.item_type,
  );
  const [only] = fitting;
  if (only && fitting.length === 1) return only;
  const choices = (fitting.length > 0 ? fitting : kinds).map(
    (k) => `network ${k.network}, domain ${k.domain}, item_type ${k.item_type}`,
  );
  return {
    code: 'INVALID_INPUT',
    message: 'I need to know which kind you mean.',
    next_step:
      choices.length > 0 ? `Send one of these: ${choices.join('; ')}` : 'This profile has nothing to search for.',
  };
}

/** The other side of every open request on these profiles, as the limit on open requests counts them. */
async function openRequestPartners(itemIds: string[], configOf: ConfigReader): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const networks = [...new Set(apiConfig.served_domains.map((d) => d.network))];
  const partners = await Promise.all(
    networks.map(async (network) => {
      const config = await configOf(network);
      if (!config) return [];
      const rows = await db
        .select({ source: item_actions.source_item_id, target: item_actions.target_item_id })
        .from(item_actions)
        .where(
          and(
            inArray(item_actions.partition_network, [network]),
            notInArray(item_actions.action_status, terminalStatuses(config)),
            or(inArray(item_actions.source_item_id, itemIds), inArray(item_actions.target_item_id, itemIds)),
          ),
        );
      return rows.flatMap((row) => [row.source, row.target]);
    }),
  );
  return new Set(partners.flat());
}

export interface ListingSearch {
  caller: VoiceCaller;
  /** The profile to find listings for, or null for a search by words alone. */
  profile: VoiceProfile | null;
  kind: ListingKind;
  q?: string;
  /** The profile in words, for one that search has not indexed yet and so cannot rank by. */
  described?: string;
  fields?: string;
  limit: number;
}

/**
 * The top public listings of one kind. Leaves out the ones that already have an
 * open request with the profile (with any of the caller's, when none is
 * named), and the caller's and the profile owner's own.
 */
export async function searchListings(
  search: ListingSearch,
  configOf: ConfigReader,
  log: FastifyBaseLogger,
): Promise<VoiceSearchData> {
  const { caller, profile, kind, described, limit } = search;
  const config = await configOf(kind.network);
  if (!config) throw new Error(`network config unavailable: ${kind.network}`);

  const mine = (await listVoiceProfiles(caller)).map((p) => p.item_id);
  const hidden = new Set([...mine, ...(await openRequestPartners(profile ? [profile.item_id] : mine, configOf))]);
  const owners = new Set([caller.account_id, profile?.owner_id]);

  const listings = new Map<string, VoiceListing>();
  let matched = profile !== null;
  for (let page = 0; page < MAX_PAGES && listings.size < limit; page += 1) {
    const body = DiscoverItemsBodySchema.parse({
      item_network: kind.network,
      item_domain: kind.domain,
      item_type: kind.item_type,
      q: search.q ?? described,
      anchor_item_id: described === undefined ? profile?.item_id : undefined,
      limit: PAGE,
      offset: page * PAGE,
    });
    const { items, meta } = await discoverItems(body, config, log);
    matched &&= (meta.anchor_applied || described !== undefined) && meta.sort_applied === 'relevance';
    for (const item of items) {
      if (listings.size === limit) break;
      if (hidden.has(item.item_id) || (item.created_by !== null && owners.has(item.created_by))) continue;
      listings.set(item.item_id, describeListing(config, kind, item, search.fields));
    }
    if (items.length < PAGE) break;
  }
  return { matched_to_profile: matched, listings: [...listings.values()] };
}

/** Public fields only: a hidden one would reach the bot as its mask, `A***`. */
function describeListing(
  config: NetworkConfigDocument,
  kind: ListingKind,
  item: { item_id: string; item_state: Record<string, unknown> },
  fields: string | undefined,
): VoiceListing {
  const shown = new Set(resolveTextSearchFields(config, kind.domain, kind.item_type));
  const state = Object.fromEntries(Object.entries(item.item_state).filter(([field]) => shown.has(field)));
  const domain = config.domains.find((d) => d.id === kind.domain);
  const nameField = domain?.item_schemas[kind.item_type]?.display_name_field ?? domain?.card?.title_field;
  const wanted = new Set(fields?.split(',').map((f) => f.trim()) ?? domain?.card?.default_fields);
  const details = withoutContactFields(config, kind.domain, state);
  const name = typeof nameField === 'string' ? details[nameField] : undefined;
  return {
    item_id: item.item_id,
    network: kind.network,
    domain: kind.domain,
    item_type: kind.item_type,
    name: typeof name === 'string' ? name : null,
    details: wanted.size > 0 ? Object.fromEntries(Object.entries(details).filter(([field]) => wanted.has(field))) : details,
  };
}

/** The top listings of each kind for a profile. Null when the search failed: the rest of the answer still stands. */
export async function matchesFor(
  caller: VoiceCaller,
  profile: VoiceProfile,
  limit: number,
  configOf: ConfigReader,
  log: FastifyBaseLogger,
  described?: string,
): Promise<VoiceMatches> {
  try {
    const kinds = await listingKinds(configOf, profile);
    return await Promise.all(
      kinds.map(async (kind) => ({
        item_id: profile.item_id,
        domain: kind.domain,
        ...(await searchListings({ caller, profile, kind, described, limit }, configOf, log)),
      })),
    );
  } catch (err) {
    log.error({ err }, 'matches for a voice caller failed');
    return null;
  }
}

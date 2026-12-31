import { inArray } from 'drizzle-orm';
import { item_actions, items } from '@dpg/database';
import {
  getDomainItemSchema,
  getInteractionColumnFields,
  getInteractionPiiRevealStatuses,
  interactionInputOf,
} from '@dpg/schemas';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { resolve_display_name } from '@/services/metrics/resolve_display_name';
import {
  resolveAllowedFacetFields,
  resolveAllowedFacetFilters,
  type FacetSelection,
} from '@/utils/facet_guard';
import { nearestDistanceMeters } from '@/utils/geo_distance';
import { facetsForDomain, matchesActionSearch, stateMatchesFacets } from '@/services/actions/owned_actions';
import { PRIVATE_NAME_FIELDS, privateNameShown } from '@/services/actions/visible_name';
import { decryptItemPrivate } from '@/utils/item_decrypt';
import { memoizeNetworkConfigs } from '@/utils/network_config_memo';

/** An `item_actions` row as the action reads select it. */
export type ActionViewRow = typeof item_actions.$inferSelect;

/** The sides of one action the viewer acts from. */
export interface ActionSides {
  source: boolean;
  target: boolean;
}

export interface ActionViewOptions {
  /** Which side(s) of a row the viewer holds; the counterparty is the other. */
  sidesOf: (row: ActionViewRow) => ActionSides;
  /**
   * Whether a private name may be shown at a revealing status. Owners only:
   * an org sees names masked, so an org list never carries private data.
   */
  revealPrivateNames: boolean;
  /** Items whose private name stays masked at every status; none by default. */
  alwaysMaskedItemIds?: ReadonlySet<string>;
  facets: ReadonlyArray<FacetSelection & { domain?: string }>;
  q?: string;
  log: FastifyBaseLogger;
}

/**
 * The read-side view of a set of action rows, shared by `GET /actions` and
 * `GET /actions/{action_id}`: names (a private one only at
 * a revealing status), the facet and `q` filters, distance and the
 * counterparty's `column_fields`. One `items` query resolves every side.
 */
export async function buildActionView(rows: readonly ActionViewRow[], options: ActionViewOptions) {
  const { sidesOf, revealPrivateNames, q, log } = options;
  const facetsList = options.facets;

  // Resolve a name + facet/geo metadata for every source + target item in
  // the rows:
  // - Public display_name_field (e.g. provider organisation_name): returned
  //   as-is.
  // - Private name (e.g. seeker beneficiary_name): item_state already holds
  //   the mask (e.g. "M***"); the real value is revealed only when
  //   action_status is in the interaction's reveals_pii_on_status.
  // - `meta` (item_state + item_locations): the non-PII facet/geo projection
  //   the enriched path filters and sorts on.
  const { names: resolvedNames, meta: itemMeta } = await resolveItemNames(rows, log);

  // Pre-resolve reveals_pii_on_status per action row, mirroring the
  // contact-details gate so the list never reveals what that would refuse.
  // A resolution failure falls back to an empty set (mask).
  const getNetworkConfigCached = memoizeNetworkConfigs((err, network) =>
    log.warn({ err, network }, 'network config unavailable in the action view — masking'),
  );

  // The counterparty is whichever side of the action the caller does NOT
  // own; `myId` is the other side. For 'received' this is source; for
  // 'initiated' it's target; for 'all' this still resolves the non-owned
  // side per row regardless of which query param scoped the fetch.
  const counterpartyId = (row: ActionViewRow) => (sidesOf(row).target ? row.source_item_id : row.target_item_id);
  const myId = (row: ActionViewRow) => (sidesOf(row).target ? row.target_item_id : row.source_item_id);

  const distanceFor = (row: ActionViewRow): number | null =>
    nearestDistanceMeters(
      itemMeta.get(myId(row))?.item_locations,
      itemMeta.get(counterpartyId(row))?.item_locations,
    );

  // The allowed (declared, non-private) facet fields depend only on the
  // counterparty's network/domain/item_type, so they are cached per triple.
  const facetAllowedCache = new Map<string, ReturnType<typeof resolveAllowedFacetFilters>>();
  const allowedFacetsFor = async (cMeta: ItemMeta | undefined) => {
    if (!cMeta || facetsList.length === 0) return [];
    const cacheKey = `${cMeta.item_network}::${cMeta.item_domain}::${cMeta.item_type}`;
    const cached = facetAllowedCache.get(cacheKey);
    if (cached) return cached;
    let allowed: ReturnType<typeof resolveAllowedFacetFilters> = [];
    try {
      const cfg = await getNetworkConfigCached(cMeta.item_network);
      if (cfg) {
        allowed = resolveAllowedFacetFilters(
          cfg,
          cMeta.item_domain,
          cMeta.item_type,
          facetsForDomain(facetsList, cMeta.item_domain),
        );
      }
    } catch (err) {
      log.warn(
        { err, network: cMeta.item_network, domain: cMeta.item_domain, item_type: cMeta.item_type },
        'facet schema resolution failed in the action view — dropping facets for this item type',
      );
    }
    facetAllowedCache.set(cacheKey, allowed);
    return allowed;
  };

  // A row passes when, for every allowed selection (private/undeclared
  // fields are dropped by allowedFacetsFor), the counterparty's
  // item_state[field] intersects the selected values. No counterparty
  // metadata (e.g. item deleted) passes: fail-open on the filter only, with
  // no state to leak.
  const passesFacets = async (row: ActionViewRow): Promise<boolean> => {
    if (facetsList.length === 0) return true;
    const cMeta = itemMeta.get(counterpartyId(row));
    const allowed = await allowedFacetsFor(cMeta);
    const state = cMeta?.item_state ?? {};
    return stateMatchesFacets(state, allowed);
  };

  const revealStatusesByAction = new Map<string, readonly string[]>();
  const resolveRevealStatuses = async (rows: readonly ActionViewRow[]) => {
  const pending = rows.filter((row) => !revealStatusesByAction.has(row.action_id));
  // Every network's config first (memoised, in parallel), then the rows.
  const configs = new Map(
    await Promise.all(
      [...new Set(pending.map((r) => r.target_item_network))].map(
        async (network) => [network, await getNetworkConfigCached(network)] as const,
      ),
    ),
  );
  for (const row of pending) {
    let statuses: readonly string[] = [];
    try {
      const cfg = configs.get(row.target_item_network);
      if (cfg) {
        statuses = getInteractionPiiRevealStatuses(cfg, interactionInputOf(row));
      }
    } catch (err) {
      log.warn(
        { err, action_id: row.action_id, action_type: row.action_type },
        'pii reveal-status resolution failed in the action view — defaulting to masked',
      );
    }
    revealStatusesByAction.set(row.action_id, statuses);
  }
  };

  // Memoise decrypts per item: the same item can appear on several rows.
  const unmaskedCache = new Map<string, string | null>();
  const unmask = (id: string): string | null => {
    if (unmaskedCache.has(id)) return unmaskedCache.get(id) ?? null;
    const entry = resolvedNames.get(id);
    if (entry?.kind !== 'private') {
      unmaskedCache.set(id, null);
      return null;
    }
    let value: string | null = null;
    try {
      const { mergedState } = decryptItemPrivate({
        item_state: entry.publicState,
        item_private_state: entry.encrypted,
      });
      const raw = mergedState[entry.fieldName];
      if (typeof raw === 'string' && raw.trim().length > 0) value = raw.trim();
    } catch (err) {
      log.warn(
        { err, item_id: id, field: entry.fieldName },
        'pii decrypt failed in the action view — falling back to mask',
      );
    }
    unmaskedCache.set(id, value);
    return value;
  };

  const privateNameVisible = (id: string, actionId: string, status: string, lifecycleStatus: string): boolean =>
    revealPrivateNames &&
    !options.alwaysMaskedItemIds?.has(id) &&
    privateNameShown(revealStatusesByAction.get(actionId) ?? [], status, lifecycleStatus);

  // The name as this caller may see it on this row: a public name, or a
  // private one revealed by this action's status on a live profile. null for
  // a name that stays masked — search only ever matches these.
  const visibleName = (id: string, actionId: string, status: string): string | null => {
    const entry = resolvedNames.get(id);
    if (!entry) return null;
    if (entry.kind === 'public') return entry.value;
    if (privateNameVisible(id, actionId, status, entry.lifecycle_status)) {
      return unmask(id);
    }
    return null;
  };

  const displayName = (
    id: string,
    actionId: string,
    status: string,
  ): string | null => {
    const entry = resolvedNames.get(id);
    if (!entry) return null;
    if (entry.kind === 'public') return entry.value;
    // Private field: reveal only when this action's status is in
    // reveals_pii_on_status and the named profile is live (as the
    // contact-details gate does); a paused/draft profile stays masked.
    if (privateNameVisible(id, actionId, status, entry.lifecycle_status)) {
      return unmask(id) ?? entry.masked;
    }
    return entry.masked;
  };

  const passesSearch = (row: ActionViewRow): boolean =>
    matchesActionSearch(q, [
      visibleName(counterpartyId(row), row.action_id, row.action_status),
      visibleName(myId(row), row.action_id, row.action_status),
    ]);

  const counterpartyFor = async (row: ActionViewRow) => {
    const cMeta = itemMeta.get(counterpartyId(row));
    if (!cMeta) return null;
    let values: Record<string, unknown> = {};
    try {
      const cfg = await getNetworkConfigCached(row.target_item_network);
      const counterpartyCfg = await getNetworkConfigCached(cMeta.item_network);
      if (cfg && counterpartyCfg) {
        const fields = getInteractionColumnFields(
          cfg,
          interactionInputOf(row),
          counterpartyId(row) === row.source_item_id ? 'from' : 'to',
        );
        // Only declared, non-private fields ever leave the server, whatever
        // the config lists — so the values carry no personal data.
        const allowed = resolveAllowedFacetFields(
          getDomainItemSchema(counterpartyCfg, cMeta.item_domain, cMeta.item_type) as Record<
            string,
            unknown
          >,
        );
        values = Object.fromEntries(
          fields
            .filter((f) => allowed.has(f) && cMeta.item_state[f] != null && cMeta.item_state[f] !== '')
            .map((f) => [f, cMeta.item_state[f]]),
        );
      }
    } catch (err) {
      log.warn(
        { err, action_id: row.action_id },
        'column field resolution failed in the action view — no column values',
      );
    }
    return {
      network: cMeta.item_network,
      domain: cMeta.item_domain,
      item_type: cMeta.item_type,
      column_fields: values,
    };
  };

  const ownershipRoles = (row: ActionViewRow) => {
    const sides = sidesOf(row);
    return [...(sides.source ? (['initiated'] as const) : []), ...(sides.target ? (['received'] as const) : [])];
  };

  return {
    getNetworkConfig: getNetworkConfigCached,
    counterpartyId,
    distanceFor,
    passesFacets,
    passesSearch,
    resolveRevealStatuses,
    displayName,
    visibleName,
    counterpartyFor,
    ownershipRoles,
  };
}

type ActionRow = {
  source_item_id: string;
  source_item_network: string;
  source_item_domain: string;
  source_item_type: string;
  target_item_id: string;
  target_item_network: string;
  target_item_domain: string;
  target_item_type: string;
};

// Non-PII facet/geo projection of an item. `item_state` is the public
// (masked) projection, never the private blob, and is only read through
// `facet_guard`'s declared-non-private allowlist.
type ItemMeta = {
  item_state: Record<string, unknown>;
  item_locations: Array<{ lat: number; lng: number; label?: string }>;
  item_network: string;
  item_domain: string;
  item_type: string;
};

type ResolvedName =
  | { kind: 'public'; value: string }
  | {
      kind: 'private';
      masked: string;
      fieldName: string;
      encrypted: string;
      publicState: Record<string, unknown>;
      // Reveal the real name only when this item is live.
      lifecycle_status: string;
    };

/** The first private-name field holding a mask (e.g. "M***"), with its value. */
function maskedPrivateName(publicState: Record<string, unknown>): { masked: string; fieldName: string } | null {
  for (const f of PRIVATE_NAME_FIELDS) {
    const v = publicState[f];
    if (typeof v === 'string' && v.trim().length > 0) return { masked: v.trim(), fieldName: f };
  }
  return null;
}

/**
 * Batch-resolves a display name and a non-PII facet/geo projection for every
 * source + target item in one `items` query. `names` holds either a public
 * name or a private-name reference (masked value + encrypted blob) so the
 * handler decrypts only rows whose action_status warrants a reveal; items with
 * no resolvable name are absent and the UI shows a role-based fallback. `meta`
 * is populated for every resolved item.
 */
async function resolveItemNames(
  rows: readonly ActionRow[],
  log: FastifyBaseLogger,
): Promise<{ names: Map<string, ResolvedName>; meta: Map<string, ItemMeta> }> {
  const names = new Map<string, ResolvedName>();
  const meta = new Map<string, ItemMeta>();
  if (rows.length === 0) return { names, meta };

  const ids = new Set<string>();
  for (const r of rows) {
    ids.add(r.source_item_id);
    ids.add(r.target_item_id);
  }

  const itemRows = await db
    .select({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      item_state: items.item_state,
      item_locations: items.item_locations,
      item_private_state: items.item_private_state,
      lifecycle_status: items.lifecycle_status,
    })
    .from(items)
    .where(inArray(items.item_id, [...ids]));

  // A missing config leaves the item unnamed (masked), never an error.
  const getConfig = memoizeNetworkConfigs((err, network) =>
    log.warn({ err, network }, 'network config unavailable while resolving action names'),
  );

  for (const item of itemRows) {
    const cfg = await getConfig(item.item_network);
    const domain = cfg?.domains.find((d) => d.id === item.item_domain);
    const schema = domain?.item_schemas?.[item.item_type] as
      | { display_name_field?: string; properties?: Record<string, unknown> }
      | undefined;
    const publicState = (item.item_state ?? {}) as Record<string, unknown>;

    // Populated for every item, whether or not its name resolves below.
    meta.set(item.item_id, {
      item_state: publicState,
      item_locations: Array.isArray(item.item_locations)
        ? (item.item_locations as Array<{ lat: number; lng: number; label?: string }>)
        : [],
      item_network: item.item_network,
      item_domain: item.item_domain,
      item_type: item.item_type,
    });

    // 1. Public display name (provider org name etc.). Never masked.
    const publicName = resolve_display_name({
      schema: schema ?? {},
      item_state: publicState,
      item_id: item.item_id,
    });
    if (publicName !== item.item_id) {
      names.set(item.item_id, { kind: 'public', value: publicName });
      continue;
    }

    // 2. Private name: item_state holds the mask (e.g. "M***"); keep the
    //    encrypted blob so the handler can reveal post-accept.
    const privateName = maskedPrivateName(publicState);
    if (!privateName) continue;

    // No ciphertext (legacy row?) surfaces the masked value only.
    const encrypted = typeof item.item_private_state === 'string' ? item.item_private_state : '';
    names.set(item.item_id, {
      kind: 'private',
      masked: privateName.masked,
      fieldName: privateName.fieldName,
      encrypted,
      publicState,
      lifecycle_status: item.lifecycle_status,
    });
  }

  return { names, meta };
}

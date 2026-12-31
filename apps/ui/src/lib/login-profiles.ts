import { fetchNetworkConfig } from '@/lib/network-api';
import { fetchItems, type ItemLifecycleStatus } from '@/lib/item-api';
import type { ProfileLite } from '@/lib/post-login-route';

// The list is newest first, not live first: a user at the live limit can have
// a page of newer drafts, so a completed profile is asked for on its own.
const COMPLETED: ItemLifecycleStatus[] = ['live', 'paused', 'retired'];
const DRAFTS_PAGE = 100;

/**
 * The current user's own profiles across a network's domains, reduced to what
 * the post-login redirect needs: one completed profile if there is one, and
 * the first page of drafts. A failing request contributes an empty list so it
 * never blocks the decision.
 */
export async function fetchMyProfilesLite(networkId: string): Promise<ProfileLite[]> {
  const config = await fetchNetworkConfig(networkId);
  const perDomain = await Promise.all(
    (config.domains ?? []).map((domain) => {
      const itemType = domain.item_schemas
        ? Object.keys(domain.item_schemas)[0] ?? 'profile'
        : 'profile';
      const query = { item_network: networkId, item_domain: domain.id, item_type: itemType };
      // Each request fails on its own, so a failed drafts page never hides a completed profile.
      return Promise.all([
        // Retired counts as set up, so a retired-only user is not sent to create.
        fetchItems({ ...query, lifecycle_status: COMPLETED, limit: 1 }).then((r) => r.data, () => []),
        fetchItems({ ...query, lifecycle_status: ['draft'], limit: DRAFTS_PAGE }).then((r) => r.data, () => []),
      ]).then(([completed, drafts]) =>
        [...completed, ...drafts].map((i) => ({
          item_id: i.item_id,
          item_domain: i.item_domain,
          lifecycle_status: i.lifecycle_status ?? '',
        })),
      );
    }),
  );
  return perDomain.flat();
}

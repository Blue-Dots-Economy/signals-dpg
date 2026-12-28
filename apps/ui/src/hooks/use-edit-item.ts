import { useQuery } from '@tanstack/react-query';
import { fetchItems, type Item } from '@/lib/item-api';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';
import { readApiError } from '@/lib/api-error';

/**
 * Finds one item by id for the edit form. Its domain is unknown, so the
 * network's domains are probed in order, skipping one this API does not serve
 * (an exchange-only domain is in the network config but never stored here).
 * Resolves to `null` on a genuine miss
 * (distinct from `undefined`, not loaded) so the caller can redirect.
 * Own-data tier: 60s staleTime.
 */
export function useEditItem(network: DotNetworkSchema | null, itemId: string | null) {
  return useQuery({
    queryKey:
      network && itemId
        ? queryKeys.editItem(network.id, itemId)
        : ['edit-item', null],
    queryFn: async ({ signal }): Promise<Item | null> => {
      if (!network || !itemId) return null;
      for (const domain of network.domains ?? []) {
        const itemTypeKeys = domain.item_schemas ? Object.keys(domain.item_schemas) : [];
        const itemType = itemTypeKeys.length > 0 ? itemTypeKeys[0] : 'profile';
        let response;
        try {
          response = await fetchItems(
            {
              item_network: network.id,
              item_domain: domain.id,
              item_type: itemType,
              item_id: itemId,
              limit: 1,
            },
            signal,
          );
        } catch (err) {
          if (readApiError(err).code === 'UNSERVED_DOMAIN_BINDING') continue;
          throw err;
        }
        if (response.items.length > 0) return response.items[0];
      }
      return null;
    },
    enabled: !!network && !!itemId,
    staleTime: 60 * 1000,
  });
}

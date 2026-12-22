import { useQuery } from '@tanstack/react-query';
import { getItem, type EditableItem } from '@/lib/item-api';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';

/**
 * Reads one of the caller's items by id for the edit form, with its private
 * fields, verification view and the ETag the save sends as `If-Match`.
 * Resolves to `null` on a genuine miss, or an item of another network,
 * (distinct from `undefined`, not loaded) so the caller can redirect.
 * Own-data tier: 60s staleTime.
 */
export function useEditItem(network: DotNetworkSchema | null, itemId: string | null) {
  return useQuery({
    queryKey:
      network && itemId
        ? queryKeys.editItem(network.id, itemId)
        : ['edit-item', null],
    queryFn: async ({ signal }): Promise<EditableItem | null> => {
      if (!network || !itemId) return null;
      const item = await getItem(itemId, { include: ['verification'], reveal: ['private_state'] }, signal);
      return item && item.item_network === network.id ? item : null;
    },
    enabled: !!network && !!itemId,
    staleTime: 60 * 1000,
  });
}

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { getItem, type EditableItem } from '@/lib/item-api';
import { useAuth } from '@/contexts/auth-context';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';

/**
 * Reads one of the caller's items by id for the edit form, with its private
 * fields, verification view and the ETag the save sends as `If-Match`.
 * Resolves to `null` on a genuine miss, or an item of another network,
 * (distinct from `undefined`, not loaded) so the caller can redirect.
 * Own-data tier: 60s staleTime.
 *
 * In a child's own session (#1111) each reveal costs a guardian code, so only
 * the first read of this mount (one opening of the editor) reveals. Later
 * reads (after a save, a 412) are plain, with the private fields of the first
 * read laid under the fresh public ones.
 */
export function useEditItem(network: DotNetworkSchema | null, itemId: string | null) {
  const { user } = useAuth();
  const childSession = Boolean(user?.sessionScope);
  const revealed = React.useRef<{ itemId: string; state: Record<string, unknown> } | null>(null);

  return useQuery({
    queryKey:
      network && itemId
        ? queryKeys.editItem(network.id, itemId)
        : ['edit-item', null],
    queryFn: async ({ signal }): Promise<EditableItem | null> => {
      if (!network || !itemId) return null;
      const earlier = childSession && revealed.current?.itemId === itemId ? revealed.current : null;
      const item = await getItem(
        itemId,
        earlier ? { include: ['verification'] } : { include: ['verification'], reveal: ['private_state'] },
        signal,
      );
      if (!item || item.item_network !== network.id) return null;
      if (earlier) return { ...item, item_state: { ...earlier.state, ...item.item_state } };
      if (childSession) revealed.current = { itemId, state: item.item_state };
      return item;
    },
    enabled: !!network && !!itemId,
    staleTime: 60 * 1000,
  });
}

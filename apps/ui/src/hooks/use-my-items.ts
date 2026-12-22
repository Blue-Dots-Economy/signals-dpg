import { useQuery } from '@tanstack/react-query';
import { fetchAllItems, type Item } from '@/lib/item-api';
import { useAuth } from '@/contexts/auth-context';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';

const NO_ITEMS: Item[] = [];

interface UseMyItemsResult {
  data: Item[];
  isLoading: boolean;
  isFetched: boolean;
  /** The read failed. Only a child session's read can: see below. */
  isError: boolean;
  refetch: () => void;
}

/**
 * The current user's items across every domain of a network,
 * flattened. Own-data tier: 60s staleTime plus invalidate-on-write. A domain
 * whose fetch rejects contributes an empty list rather than failing the query.
 */
export function useMyItems(network: DotNetworkSchema | null): UseMyItemsResult {
  const { user } = useAuth();
  const childSession = Boolean(user?.sessionScope);

  const { data, isLoading, isFetched, isError, refetch } = useQuery({
    queryKey: network ? queryKeys.myItems(network.id) : ['my-items', null],
    queryFn: async ({ signal }) => {
      if (!network || !user) return [];
      // A child's own session (#1111): each read that reveals private fields
      // needs the guardian's code, so one request for the whole network, and a
      // refused or cancelled code is an error, never an empty list.
      if (childSession) {
        return fetchAllItems(
          { item_network: network.id, account_id: user.id, reveal: ['private_state'], include: ['verification'] },
          signal,
        );
      }
      const results = await Promise.all(
        (network.domains ?? []).map((domain) => {
          const itemTypeKeys = domain.item_schemas ? Object.keys(domain.item_schemas) : [];
          const itemType = itemTypeKeys.length > 0 ? itemTypeKeys[0] : 'profile';
          return fetchAllItems(
            {
              item_network: network.id,
              item_domain: domain.id,
              item_type: itemType,
              // Own items with their private fields and verification view;
              // a reveal on a list needs the account filter.
              account_id: user.id,
              reveal: ['private_state'],
              include: ['verification'],
            },
            signal,
          ).catch(() => [] as Item[]);
        }),
      );
      return results.flat();
    },
    enabled: !!network && !!user,
    staleTime: 60 * 1000,
  });

  return {
    data: data ?? NO_ITEMS,
    isLoading,
    isFetched,
    isError,
    refetch: () => {
      void refetch();
    },
  };
}

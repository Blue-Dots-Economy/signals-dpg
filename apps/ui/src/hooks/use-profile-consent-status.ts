import { useQuery } from '@tanstack/react-query';
import type { ConsentRecord } from '@dpg/schemas';
import { listConsent } from '@/lib/consent-api';
import { useAuth } from '@/contexts/auth-context';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';

/**
 * Profiles whose latest `profile_creation` record is given at the current
 * version. A withdrawn latest record, or one at an older version, does not
 * count, so the prompt comes back after a withdrawal or a statement change.
 */
export function consentedItemIds(rows: readonly ConsentRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.category === 'profile_creation' && row.item_id && row.decision === 'given' && row.is_current) {
      ids.add(row.item_id);
    }
  }
  return ids;
}

/**
 * The current user's consented profile item ids for a network, from
 * `GET /consent-records?latest=true`. Config tier (5 min); the consent flows
 * update this query. On error `data` is undefined and consumers treat it as an
 * empty set, so the gate still prompts.
 */
export function useProfileConsentStatus(network: DotNetworkSchema | null) {
  const { user } = useAuth();
  return useQuery({
    queryKey: network ? queryKeys.profileConsent(network.id) : ['profile-consent', null],
    queryFn: async (): Promise<Set<string>> => {
      if (!network) return new Set<string>();
      const rows = await listConsent({ network: network.id, categories: ['profile_creation'], latest: true });
      return consentedItemIds(rows);
    },
    enabled: !!network && !!user,
    staleTime: 5 * 60 * 1000,
  });
}

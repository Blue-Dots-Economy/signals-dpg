import { useQuery } from '@tanstack/react-query';
import type { ConsentRecord } from '@dpg/schemas';
import { listConsent } from '@/lib/consent-api';
import { useAuth } from '@/contexts/auth-context';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';

/**
 * Each profile's latest `profile_creation` decision. `given` only at the
 * current version: one at an older version is left out, so the prompt comes
 * back after a statement change. `withdrawn` is kept, so a profile the owner
 * withdrew is not prompted again straight away.
 */
export type ProfileConsentDecisions = ReadonlyMap<string, 'given' | 'withdrawn'>;

export function profileConsentDecisions(rows: readonly ConsentRecord[]): Map<string, 'given' | 'withdrawn'> {
  const decisions = new Map<string, 'given' | 'withdrawn'>();
  for (const row of rows) {
    if (row.category !== 'profile_creation' || !row.item_id) continue;
    if (row.decision === 'withdrawn') decisions.set(row.item_id, 'withdrawn');
    else if (row.is_current) decisions.set(row.item_id, 'given');
  }
  return decisions;
}

/** A copy of `prev` with `itemId` set to `decision`, for optimistic cache writes. */
export function withProfileDecision(
  prev: ProfileConsentDecisions | undefined,
  itemId: string,
  decision: 'given' | 'withdrawn',
): Map<string, 'given' | 'withdrawn'> {
  const next = new Map(prev ?? []);
  next.set(itemId, decision);
  return next;
}

/**
 * The current user's profile consent decisions for a network, from
 * `GET /consent-records?latest=true`. Config tier (5 min); the consent flows
 * update this query. On error `data` is undefined and consumers treat it as
 * empty, so the gate still prompts.
 */
export function useProfileConsentStatus(network: DotNetworkSchema | null) {
  const { user } = useAuth();
  return useQuery({
    queryKey: network ? queryKeys.profileConsent(network.id) : ['profile-consent', null],
    queryFn: async (): Promise<ProfileConsentDecisions> => {
      if (!network) return new Map();
      const rows = await listConsent({ network: network.id, categories: ['profile_creation'], latest: true });
      return profileConsentDecisions(rows);
    },
    enabled: !!network && !!user,
    staleTime: 5 * 60 * 1000,
  });
}

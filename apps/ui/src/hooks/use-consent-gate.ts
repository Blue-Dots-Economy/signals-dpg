import { useQuery } from '@tanstack/react-query';
import type { ConsentConfigDocument } from '@dpg/schemas';
import { listConsent } from '@/lib/consent-api';
import {
  acceptedGateVersions,
  currentGateVersions,
  outstandingGateCategories,
  recordedVariant,
  type ConsentVariant,
} from '@/lib/consent-gate';
import { useConsentConfig } from './use-consent-config';
import { useNetworkTheme } from '@/theme/theme-provider';
import { useAuth } from '@/contexts/auth-context';

type ConsentCategory = 'terms' | 'privacy';

interface CurrentVersions {
  terms: number;
  privacy: number;
}

interface UseConsentGateResult {
  needed: ConsentCategory[];
  config: ConsentConfigDocument | null;
  currentVersions: CurrentVersions | null;
  /**
   * Which document set applies: the variant the server stamped on the
   * account's terms record. The client must not decide it.
   */
  variant: ConsentVariant;
  isLoading: boolean;
  refetch: () => void;
}

export function useConsentGate(): UseConsentGateResult {
  const { themeId } = useNetworkTheme();
  const { isAuthenticated } = useAuth();
  const { config, isLoading: configLoading } = useConsentConfig();

  const {
    data: rows,
    isLoading: statusLoading,
    refetch,
  } = useQuery({
    queryKey: ['consent-status', themeId],
    queryFn: () => listConsent({ network: themeId, categories: ['platform_terms', 'privacy'], latest: true }),
    enabled: !!themeId && isAuthenticated,
    staleTime: 0,
  });

  const isLoading = configLoading || statusLoading;

  if (!config || !rows) {
    return {
      needed: [],
      config,
      currentVersions: null,
      variant: 'adult',
      isLoading,
      refetch,
    };
  }

  const variant: ConsentVariant = recordedVariant(rows, themeId);
  const currentVersions: CurrentVersions = currentGateVersions(config, variant);
  const needed: ConsentCategory[] = outstandingGateCategories(config, variant, acceptedGateVersions(rows, themeId));

  return {
    needed,
    variant,
    config,
    currentVersions,
    isLoading,
    refetch,
  };
}

import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConsentConfigDocument } from '@dpg/schemas';
import { consentConfigsIn } from '@/lib/consent-api';
import { localizeConsentConfig } from '@/lib/consent-labels';
import { fetchSharedSchemaEntries, useNetworkLabels } from './use-network-config';
import { useNetworkTheme } from '@/theme/theme-provider';
import { queryKeys } from '@/lib/query-keys';

export function mergeConsentConfig(
  networkDefault: ConsentConfigDocument,
  brandOverride?: ConsentConfigDocument,
): ConsentConfigDocument {
  if (!brandOverride) return networkDefault;

  return {
    documents: {
      terms: brandOverride.documents.terms ?? networkDefault.documents.terms,
      privacy: brandOverride.documents.privacy ?? networkDefault.documents.privacy,
      profile_creation:
        brandOverride.documents.profile_creation ?? networkDefault.documents.profile_creation,
    },
    // Merged per document, like `documents`: a brand overriding only the U18
    // terms keeps the network's U18 privacy, and minors never fall back to the
    // adult copy.
    u18_documents: mergeU18Documents(networkDefault.u18_documents, brandOverride.u18_documents),
    actions: brandOverride.actions ?? networkDefault.actions,
  };
}

function mergeU18Documents(
  base: ConsentConfigDocument['u18_documents'],
  override: ConsentConfigDocument['u18_documents'],
): ConsentConfigDocument['u18_documents'] {
  if (!base) return override;
  if (!override) return base;
  return {
    terms: override.terms ?? base.terms,
    privacy: override.privacy ?? base.privacy,
    profile_creation: override.profile_creation ?? base.profile_creation,
    guardian_declaration: override.guardian_declaration ?? base.guardian_declaration,
  };
}

interface UseConsentConfigResult {
  config: ConsentConfigDocument | null;
  isLoading: boolean;
}

export function useConsentConfig(): UseConsentConfigResult {
  const { themeId, brand } = useNetworkTheme();
  const queryClient = useQueryClient();

  const labels = useNetworkLabels(themeId);

  const { data, isLoading } = useQuery({
    queryKey: queryKeys.consentConfig(themeId, brand),
    queryFn: async () => {
      const entries = consentConfigsIn(await fetchSharedSchemaEntries(queryClient), themeId);
      const networkDefault = entries.find((e) => e.brand === null);
      if (!networkDefault) return null;
      const brandEntry = brand ? entries.find((e) => e.brand === brand) : undefined;
      return { networkDefault: networkDefault.schema, brandOverride: brandEntry?.schema };
    },
    staleTime: 5 * 60 * 1000,
  });

  // Translations belong to the network's own text, so they are laid on before
  // a brand override, whose documents stay in English.
  const config = React.useMemo(() => {
    if (!data) return null;
    const consent = labels?.consent;
    const localized = localizeConsentConfig(data.networkDefault, typeof consent === 'object' ? consent : null);
    return mergeConsentConfig(localized, data.brandOverride);
  }, [data, labels]);

  return { config, isLoading };
}

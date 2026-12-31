import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConsentConfigDocument } from '@dpg/schemas';
import type { LabelTree } from '@dpg/schemas/network_labels';
import { consentConfigsIn, type ConsentConfigEntry } from '@/lib/consent-api';
import { consentRoleNouns, localizeConsentConfig } from '@/lib/consent-labels';
import type { ConsentRoleNouns } from '@/lib/consent-copy';
import { group } from '@/lib/network-labels';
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

/**
 * The network default in the labels' language, then the brand's override.
 * Translations belong to the network's own text, so brand documents stay in English.
 */
export function resolveConsentConfig(
  entries: readonly ConsentConfigEntry[],
  brand: string | null,
  labels: LabelTree | null,
): ConsentConfigDocument | null {
  const networkDefault = entries.find((e) => e.brand === null);
  if (!networkDefault) return null;
  const brandEntry = brand ? entries.find((e) => e.brand === brand) : undefined;
  const localized = localizeConsentConfig(networkDefault.schema, group(labels?.consent));
  return mergeConsentConfig(localized, brandEntry?.schema);
}

interface UseConsentConfigResult {
  config: ConsentConfigDocument | null;
  isLoading: boolean;
  /** Counterparty nouns for action consent statements, in the current language. */
  roles: ConsentRoleNouns;
}

export function useConsentConfig(): UseConsentConfigResult {
  const { themeId, brand } = useNetworkTheme();
  const queryClient = useQueryClient();

  const labels = useNetworkLabels(themeId);

  const { data: entries, isLoading } = useQuery({
    queryKey: queryKeys.consentConfig(themeId, brand),
    queryFn: async () => consentConfigsIn(await fetchSharedSchemaEntries(queryClient), themeId),
    staleTime: 5 * 60 * 1000,
  });

  const config = React.useMemo(
    () => (entries ? resolveConsentConfig(entries, brand, labels) : null),
    [entries, brand, labels],
  );

  const roles = React.useMemo(() => consentRoleNouns(labels), [labels]);

  return { config, isLoading, roles };
}

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { SetURLSearchParams } from 'react-router-dom';
import { useVerifyingDomains } from '@/hooks/use-verification-settings';

export interface VerifiedOnlyControl {
  selected: boolean;
  onChange: (selected: boolean) => void;
}

interface Options {
  networkId: string | undefined;
  /** The domains on screen: the list's one domain, or the map's selected domains. */
  domains: readonly string[];
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
}

/** The "Verified only" filter, kept in `?verified=1`; offered when a domain on screen uses verification. */
export function useVerifiedOnlyFilter({ networkId, domains, searchParams, setSearchParams }: Options) {
  const { t } = useTranslation();
  const verifyingDomains = useVerifyingDomains(networkId ?? '', domains);
  const available = verifyingDomains.length > 0;
  const selected = available && searchParams.get('verified') === '1';
  const onChange = React.useCallback(
    (next: boolean) =>
      setSearchParams((prev) => {
        if (next) prev.set('verified', '1');
        else prev.delete('verified');
        return prev;
      }),
    [setSearchParams],
  );
  const control = React.useMemo<VerifiedOnlyControl | undefined>(
    () => (available ? { selected, onChange } : undefined),
    [available, selected, onChange],
  );
  const chip = React.useMemo(
    () => (control ? { ...control, label: t('verification.status_verified') } : undefined),
    [control, t],
  );
  return { selected, control, chip, verifyingDomains };
}

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { SetURLSearchParams } from 'react-router-dom';
import { useVerificationSettings } from '@/hooks/use-verification-settings';

export interface VerifiedOnlyControl {
  selected: boolean;
  onChange: (selected: boolean) => void;
}

interface Options {
  networkId: string | undefined;
  domain: string | null;
  isListView: boolean;
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
}

/** The list view's "Verified only" filter, kept in `?verified=1`; offered only when the domain uses verification. */
export function useVerifiedOnlyFilter({ networkId, domain, isListView, searchParams, setSearchParams }: Options) {
  const { t } = useTranslation();
  const settings = useVerificationSettings(networkId ?? '', domain ?? undefined);
  const available = isListView && settings !== null;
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
  return { selected, control, chip };
}

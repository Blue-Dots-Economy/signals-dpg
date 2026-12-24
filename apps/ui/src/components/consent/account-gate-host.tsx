import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { useAuth } from '@/contexts/auth-context';
import { useNetworkTheme } from '@/theme/theme-provider';
import { brandOrNull } from '@/lib/consent-gate';
import { loadAccountGate } from '@/lib/post-login-gates';
import { queryKeys } from '@/lib/query-keys';
import { AccountAgeGate } from '@/components/consent/u18/account-age-gate';
import { AccountConsentGate } from '@/components/consent/account-consent-gate';
import { AccountGateError } from '@/components/consent/account-gate-error';

/**
 * Holds every signed-in page until the account's own steps are done: the year
 * of birth (where it matters), then the current terms and privacy
 * (signals-dpg#1061). Mounted once in the app shell, so a reload, a direct
 * link or the way back from the "who is using" chooser is gated as well.
 *
 * Skipped on the sign-in pages (`/auth/*`), on `/legal`, and in a child's own
 * session: the terms there are the guardian's, and only the guardian can
 * accept them. The API enforces the same rules; this is the person's way
 * through them.
 */
/** The account gate query, shared by the host and by pages that must wait for it. */
function useAccountGate() {
  const { user } = useAuth();
  const { themeId, brand } = useNetworkTheme();
  const { pathname } = useLocation();

  const accountId = user?.id ?? null;
  const exempt = pathname.startsWith('/auth/') || pathname.startsWith('/legal');
  const active = accountId !== null && !user?.sessionScope && !exempt;
  const brandKey = brandOrNull(brand);
  const key = queryKeys.accountGate(accountId ?? '', themeId, brandKey);

  const gate = useQuery({
    queryKey: key,
    queryFn: () => loadAccountGate(accountId ?? '', themeId, brandKey),
    enabled: active,
    retry: false,
    staleTime: 5 * 60 * 1000,
  });
  return { accountId, active, key, gate };
}

/**
 * True while the account gate is showing, or has not been read yet, so a page
 * holds its own prompts (the profile consent modal) until the account's are done.
 */
export function useAccountGatePending(): boolean {
  const { active, gate } = useAccountGate();
  return active && gate.data?.kind !== 'clear';
}

export function AccountGateHost() {
  const { signOut } = useAuth();
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { accountId, active, key, gate } = useAccountGate();

  if (!active || accountId === null) return null;
  const leave = () => {
    void signOut();
  };
  const recheck = () => {
    void queryClient.invalidateQueries({ queryKey: key });
  };

  if (gate.isError) {
    return <AccountGateError busy={gate.isFetching} onRetry={recheck} onSignOut={leave} />;
  }
  if (gate.isPending) {
    // Covers the page until the gate decides, so nothing under it can be used first.
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label={t('consent.gate_checking', 'Checking your account')}
        data-testid="account-gate-loading"
        className="fixed inset-0 z-50 flex items-center justify-center bg-background"
      >
        <Loader2 aria-hidden="true" className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (gate.data?.kind === 'age') {
    return <AccountAgeGate accountId={accountId} onAdult={recheck} onSignOut={leave} />;
  }
  if (gate.data?.kind === 'consent') {
    return (
      <AccountConsentGate
        outstanding={gate.data.outstanding}
        onSignOut={leave}
        onDone={() => {
          queryClient.setQueryData(key, { kind: 'clear' });
          recheck();
        }}
      />
    );
  }
  return null;
}

import { useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Loader2, OctagonX, UserRound, UsersRound } from 'lucide-react';
import { AuthShell } from '@/components/layout/auth-shell';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/auth-context';
import { listSignInIdentities, selectSignInIdentity, type SignInIdentity } from '@/lib/auth-api';
import { apiErrorMessage, codeMessage } from '@/lib/api-error';
import { markSharedSignIn } from '@/lib/who-is-using';

/** Only same-app paths, so the chooser cannot be used to send someone elsewhere. */
function safeReturnTo(raw: string | null): string {
  return raw && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/';
}

/**
 * "Who is using the app?" (#1111). One sign-in can belong to several people:
 * a parent or guardian and each child who uses the same phone or email. The
 * choice is bound to this browser session on the server; switching person
 * does not sign out.
 */
export function WhoIsUsingPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { isAuthenticated, isLoading, reloadUser } = useAuth();
  const [choosing, setChoosing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const returnTo = safeReturnTo(searchParams.get('redirect'));
  const minorSessionsOff = searchParams.get('reason') === 'minor_sessions_disabled';

  const { data: identities, isLoading: listing, isError, refetch } = useQuery({
    queryKey: ['sign-in-identities'],
    queryFn: async () => {
      const list = await listSignInIdentities();
      if (list.length > 1) markSharedSignIn();
      return list;
    },
    enabled: isAuthenticated,
    staleTime: 0,
  });

  if (isLoading) return null;
  if (!isAuthenticated) {
    return <Navigate to={`/auth/login?redirect=${encodeURIComponent(returnTo)}`} replace />;
  }

  const choose = async (identity: SignInIdentity) => {
    setChoosing(identity.identity_id);
    setError(null);
    try {
      await selectSignInIdentity(identity.identity_id);
      await reloadUser();
      void navigate(returnTo, { replace: true });
    } catch (err) {
      setError(apiErrorMessage(err, t));
    } finally {
      setChoosing(null);
    }
  };

  return (
    <AuthShell>
      <div className="mb-6">
        <h2 className="text-3xl font-bold text-foreground">{t('who.heading', 'Who is using the app?')}</h2>
        <p className="mt-1.5 text-sm text-muted-foreground">
          {t('who.sub', 'This sign-in is shared. Choose who you are, so you see only your own profiles.')}
        </p>
      </div>

      {minorSessionsOff && (
        <p className="mb-4 text-sm text-muted-foreground" role="status">
          {codeMessage('MINOR_SESSIONS_DISABLED', t)}
        </p>
      )}

      {error && (
        <Alert variant="destructive" className="mb-4">
          <OctagonX className="size-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {listing && <Loader2 className="mx-auto size-6 animate-spin text-muted-foreground" />}

      {isError && (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{t('who.load_error', 'We could not load who uses this sign-in.')}</p>
          <Button type="button" variant="outline" onClick={() => void refetch()}>
            {t('common.retry', 'Try again')}
          </Button>
        </div>
      )}

      <ul className="space-y-3">
        {identities?.map((identity) => (
          <li key={identity.identity_id}>
            <button
              type="button"
              disabled={choosing !== null}
              onClick={() => void choose(identity)}
              className="flex w-full items-center gap-4 rounded-xl border border-border px-4 py-4 text-left transition-colors hover:border-foreground/30 disabled:opacity-60"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                {identity.kind === 'guardian' ? <UsersRound className="size-5" /> : <UserRound className="size-5" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-semibold text-foreground">{identity.label}</span>
                <span className="mt-0.5 block text-sm text-muted-foreground">
                  {identity.kind === 'guardian'
                    ? t('who.guardian', 'Parent or guardian')
                    : t('who.child', 'Child, 18 or under')}
                </span>
              </span>
              {choosing === identity.identity_id && <Loader2 className="size-4 animate-spin" />}
            </button>
          </li>
        ))}
      </ul>
    </AuthShell>
  );
}

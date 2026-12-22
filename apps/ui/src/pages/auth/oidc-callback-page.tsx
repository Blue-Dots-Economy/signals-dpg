import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, OctagonX } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AuthShell } from '@/components/layout/auth-shell';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/auth-context';
import { useAuthConfig } from '@/hooks/use-auth-config';
import { endBffSession } from '@/lib/bff-session';
import type { OutstandingConsent } from '@/lib/consent-gate';
import { takePendingSignupExtras } from '@/lib/pending-signup-extras';
import { setAccountAge } from '@/lib/account-api';
import { needsAccountAge, outstandingAccountConsent } from '@/lib/post-login-gates';
import { AccountConsentGate } from '@/components/consent/account-consent-gate';
import { AccountAgeGate } from '@/components/consent/u18/account-age-gate';
import { MINOR_ACCOUNT_PATH } from '@/lib/minor-account';
import { useNetworkTheme } from '@/theme/theme-provider';
import { getServedScope } from '@/lib/served-binding';
import { setPendingWrongPortal } from '@/lib/pending-wrong-portal';
import { evaluateDomainGate, resolveHeldDomains } from '@/lib/domain-gate';
import { setStoredSignupDomain } from '@/lib/signup-domain';
import { setUserDomains } from '@/lib/user-api';
import { resolvePostLoginLanding } from '@/lib/post-login-landing';
import { markSharedSignIn, whoIsUsingUrl } from '@/lib/who-is-using';

/**
 * Durable write of the signup form's domain/age. The server parks these in
 * Redis for 30 minutes and swallows failures, so this authenticated write is
 * the backstop against landing with `domains = null` / `age = null` (a null
 * age is fail-closed server-side in a guardian-gated domain). Idempotent with
 * the server-side stash.
 */
async function flushPendingSignupExtras(
  accountId: string,
  network: string,
  persistErrorMessage: string,
): Promise<void> {
  const signupExtras = takePendingSignupExtras();
  if (!signupExtras) return;
  // Also hand the domain to profile-form-page (one-shot).
  setStoredSignupDomain(network, signupExtras.domain);
  try {
    await setUserDomains([signupExtras.domain]);
  } catch {
    // Best-effort: profile-form falls back to held items if unset.
  }
  if (signupExtras.age !== undefined) {
    try {
      await setAccountAge(accountId, signupExtras.age);
    } catch {
      toast.error(persistErrorMessage);
    }
  }
}

/**
 * Landing page after the Keycloak round trip (`/auth/callback`).
 *
 * The API has already exchanged the code and set the session cookie. This page
 * asks who the session belongs to (which provisions the local `user` mirror on
 * a first login), then runs the wrong-portal check, the year of birth, the
 * terms/privacy gate and the landing decision. On failure it surfaces the API's own message.
 */
export function OidcCallbackPage() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { completeKeycloakLogin, signOut, endLocalSession } = useAuth();
  const { config: authCfg, isLoading: isConfigLoading } = useAuthConfig();
  const { themeId, brand } = useNetworkTheme();
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  /**
   * Terms/privacy still outstanding, asked once the session exists. Without
   * it a migrated user, or one who signed up before a version bump, is never
   * re-prompted.
   */
  const [consentGate, setConsentGate] = useState<
    (OutstandingConsent & { returnTo: string }) | null
  >(null);
  /** Held on the year-of-birth step after login and before landing. */
  const [ageGate, setAgeGate] = useState<{ accountId: string; returnTo: string } | null>(null);

  // Runs once: StrictMode double-invokes effects in development, and the chain
  // below writes the parked signup domain/age.
  const exchangeStarted = useRef(false);

  useEffect(() => {
    // Wait for the auth config. The work below runs once behind the ref guard;
    // deciding before `/api/v1/auth/config` resolves would report "not
    // configured" permanently, and Keycloak's still-valid SSO cookie would
    // bounce the user straight back here.
    if (isConfigLoading) return;
    if (exchangeStarted.current) return;

    // Config loaded but names no Keycloak (unconfigured, or the request
    // failed). Say so rather than reporting a broken sign-in.
    if (!authCfg?.keycloak) {
      exchangeStarted.current = true;
      setError(t('auth.oidc_error_unconfigured'));
      return;
    }

    exchangeStarted.current = true;
    let cancelled = false;

    // Not awaited: an effect cannot be async. The body reports its own failures.
    void (async () => {
      try {
        // The API already exchanged the code and set the session cookie; it
        // hands the flow's parameters back on the redirect.
        const params = new URLSearchParams(window.location.search);
        const returnTo = params.get('returnTo') ?? undefined;
        const me = await completeKeycloakLogin();

        // Several people share this sign-in (#1111). Every other route refuses
        // until one is chosen, so choose first, then come back here with the
        // same parameters to finish the steps below for that person.
        if (me.identityChoiceRequired) {
          markSharedSignIn();
          void navigate(whoIsUsingUrl(`/auth/callback${window.location.search}`), { replace: true });
          return;
        }

        // A child signed in as themselves acts on the guardian's account. The
        // account-level steps below (signup extras, account age, terms) are the
        // guardian's and closed to this session, so land straight away.
        if (me.sessionScope) {
          void navigate(returnTo ?? '/', { replace: true });
          return;
        }

        // Per-domain gate: turn away a user who already holds a profile in a
        // domain this deployment does not serve, before any write. The held
        // domains are reused by the U18 gate below.
        let heldDomains: string[] | null = null;

        const scope = getServedScope();
        if (scope) {
          const held = await resolveHeldDomains(scope.network);
          heldDomains = held;
          const gate = evaluateDomainGate(held, scope.domains);
          if (!gate.allow) {
            // Park the reason before signing out: signOut() hands the browser
            // to Keycloak's end-session endpoint, which returns a fresh
            // document, so router state is lost. `WrongPortalToast` reads it
            // back.
            setPendingWrongPortal(gate.heldDomain);
            await signOut();
            // Still reached when no end-session redirect happens. Both paths
            // share the `wrong-portal-block` toast id, so the user sees one
            // message.
            void navigate('/auth/login', {
              replace: true,
              state: { wrongPortalDomain: gate.heldDomain },
            });
            return;
          }
        }

        // Durable write of the signup form's domain/age.
        await flushPendingSignupExtras(me.id, themeId, t('auth.toast_consent_persist_error'));

        // First-login profile redirect. Resolved once so all three exits below
        // share the landing; after the parked writes but before the gates, so
        // a gated user clears the gate first and then lands on the form.
        const landing = await resolvePostLoginLanding(themeId, returnTo ?? '/');

        // The year of birth comes before the terms/privacy gate: someone aged
        // 18 or under is signed out at that step and must not accept terms.
        if (await needsAccountAge(me.id, themeId, heldDomains)) {
          setAgeGate({ accountId: me.id, returnTo: landing });
          return;
        }

        const outstanding = await outstandingAccountConsent(themeId, brand);
        if (outstanding) {
          setConsentGate({ ...outstanding, returnTo: landing });
          return;
        }

        // Navigate regardless of `cancelled`: `completeKeycloakLogin` re-renders
        // this page and may run the effect cleanup, and gating on the flag
        // stranded authenticated users on the spinner. The flag only prevents
        // setState after unmount (see the catch).
        void navigate(landing, { replace: true });
      } catch (err) {
        if (cancelled) return;
        // Someone aged 18 or under: a page of its own, not an error. The API
        // holds no session for them, so forget it here too.
        if (extractCode(err) === 'MINOR_ACCOUNT') {
          endLocalSession();
          void navigate(MINOR_ACCOUNT_PATH, { replace: true });
          return;
        }
        setErrorCode(extractCode(err));
        setError(extractMessage(err) ?? t('auth.oidc_error_desc'));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authCfg, brand, completeKeycloakLogin, endLocalSession, isConfigLoading, navigate, signOut, t, themeId]);

  // Blocking year-of-birth step. An adult goes on to terms/privacy; someone
  // aged 18 or under is asked to hand over to a parent or guardian.
  if (ageGate) {
    return (
      <AuthShell>
        <AccountAgeGate
          inline
          accountId={ageGate.accountId}
          onAdult={() => {
            const { returnTo } = ageGate;
            setAgeGate(null);
            void outstandingAccountConsent(themeId, brand).then((outstanding) => {
              if (outstanding) setConsentGate({ ...outstanding, returnTo });
              else void navigate(returnTo, { replace: true });
            });
          }}
          onSignOut={() => {
            void signOut();
            void navigate('/auth/login', { replace: true });
          }}
        />
      </AuthShell>
    );
  }

  if (consentGate) {
    return (
      <>
        <AccountConsentGate
          outstanding={consentGate}
          onDone={() => {
            const { returnTo } = consentGate;
            setConsentGate(null);
            void navigate(returnTo, { replace: true });
          }}
        />
        <AuthShell>
          <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-16">
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
            <p className="text-sm text-muted-foreground">{t('auth.oidc_signing_in')}</p>
          </div>
        </AuthShell>
      </>
    );
  }

  if (!error) {
    return (
      <AuthShell>
        <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-16">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t('auth.oidc_signing_in')}</p>
        </div>
      </AuthShell>
    );
  }

  /**
   * Ends the session so the user can sign in as someone else. A forced
   * re-prompt (`prompt=login`) re-authenticates the current user, so naming a
   * different one makes Keycloak report `invalid_user_credentials` ("Invalid
   * username or password"). Only ending the session clears the authenticated
   * user. `endBffSession` destroys the server-side session and hands off to
   * Keycloak's end-session endpoint.
   */
  const switchAccount = async (): Promise<void> => {
    try {
      const ended = await endBffSession();
      // `endBffSession` navigates to Keycloak itself on success. `false` means
      // the server did not end the session and nothing is navigating.
      if (!ended) void navigate('/auth/login', { replace: true });
    } catch {
      void navigate('/auth/login', { replace: true });
    }
  };

  // The API's message is English, so prefer a localised equivalent when one
  // exists.
  const body = LOCALISED_REJECTION_KEYS[errorCode ?? ''] ?? '';

  return (
    <AuthShell>
      <div className="mx-auto flex max-w-md flex-col gap-4 py-16">
        <Alert variant="destructive">
          <OctagonX className="size-4" />
          <AlertTitle>{t('auth.oidc_error_title')}</AlertTitle>
          <AlertDescription>{body ? t(body) : error}</AlertDescription>
        </Alert>
        {isRecoverableIdentity(errorCode) ? (
          // "Back to sign in" would loop: Keycloak's still-valid SSO cookie
          // hands back the same identity and the same error.
          <Button onClick={() => void switchAccount()}>{t('auth.switch_account')}</Button>
        ) : (
          <Button onClick={() => navigate('/auth/login', { replace: true })}>
            {t('auth.oidc_retry')}
          </Button>
        )}
      </div>
    </AuthShell>
  );
}

/**
 * Rejections whose copy is localised, keyed by the API's error code. Others
 * fall back to the API's English message.
 */
const LOCALISED_REJECTION_KEYS: Readonly<Record<string, string>> = {
  TOKEN_AGGREGATOR_ACCOUNT: 'auth.aggregator_account_no_signals',
  TOKEN_ROLE_REJECTED: 'auth.non_participant_no_signals',
};

/**
 * Refusals about the signed-in account itself. "Try again" cannot help with
 * these: Keycloak's sign-in is still live, so it hands back the same account
 * and the same error. Ending the sign-in lets the user enter a different
 * phone or email. Outages (IDENTITY_PROVIDER_UNAVAILABLE, PROVISIONING_FAILED)
 * stay on "Try again", since the same account can succeed on a retry.
 */
const ACCOUNT_REFUSALS: ReadonlySet<string> = new Set([
  'TOKEN_AGGREGATOR_ACCOUNT',
  'TOKEN_ROLE_REJECTED',
  'SELF_SIGNUP_DISABLED',
  'IDENTITY_CONFLICT',
  'NO_IDENTIFIER',
  'USER_BANNED',
  'LOGIN_CHANNEL_DISABLED',
]);

/** Whether the error page should end the sign-in rather than retry it. */
function isRecoverableIdentity(errorCode: string | null | undefined): boolean {
  return errorCode != null && ACCOUNT_REFUSALS.has(errorCode);
}

/**
 * Reads the API's machine-readable error code, when present.
 * `TOKEN_AGGREGATOR_ACCOUNT` means the shared realm's SSO session belongs to an
 * aggregator account.
 */
function extractCode(err: unknown): string | null {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return typeof code === 'string' && code !== '' ? code : null;
}

/**
 * Pulls a human-readable reason out of a failure, usually an axios error from
 * `/api/v1/auth/me` carrying the API's `{ code, error, message }`. A failed
 * code exchange never reaches this page: the API redirects to
 * `/auth/login?auth_error=1` instead.
 */
function extractMessage(err: unknown): string | null {
  const apiMessage = (
    err as { response?: { data?: { message?: unknown } } } | null
  )?.response?.data?.message;
  if (typeof apiMessage === 'string' && apiMessage.trim() !== '') return apiMessage;

  if (err instanceof Error && err.message.trim() !== '') return err.message;
  return null;
}


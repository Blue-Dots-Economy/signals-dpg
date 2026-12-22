import { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useResendCountdown } from '@/hooks/use-resend-countdown';
import { Loader2, ArrowLeft, OctagonX } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { OtpInput } from '@/components/auth/otp-input';
import { AuthShell } from '@/components/layout/auth-shell';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { requestOtp, type AuthIdentifier } from '@/lib/auth-api';
import { useAuth } from '@/contexts/auth-context';
import { getServedScope } from '@/lib/served-binding';
import { evaluateDomainGate, resolveHeldDomains } from '@/lib/domain-gate';
import { toast } from 'sonner';
import { apiErrorMessage, readApiError } from '@/lib/api-error';
import { setAccountAge } from '@/lib/account-api';
import { needsAccountAge, outstandingAccountConsent } from '@/lib/post-login-gates';
import type { OutstandingConsent } from '@/lib/consent-gate';
import { AccountConsentGate } from '@/components/consent/account-consent-gate';
import { AccountAgeGate } from '@/components/consent/u18/account-age-gate';
import { MINOR_ACCOUNT_PATH } from '@/lib/minor-account';
import { useNetworkTheme } from '@/theme/theme-provider';
import { setStoredSignupDomain, type SignupExtras } from '@/lib/signup-domain';
import { setUserDomains } from '@/lib/user-api';
import { resolvePostLoginLanding } from '@/lib/post-login-landing';

interface AuthState extends AuthIdentifier {
  userExists: boolean;
  name?: string;
  redirectTo?: string;
  /** The age (and, for a new signup, the chosen domain) captured before this
   * OTP: set for a new signup (see login-page.tsx). Null otherwise. */
  signupExtras?: SignupExtras | null;
}

function getAuthIdentifier(state: AuthState): AuthIdentifier {
  return state.email ? { email: state.email } : { phoneNumber: state.phoneNumber };
}

export function OtpPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { verifyOtp, signOut, endLocalSession } = useAuth();
  const { t } = useTranslation();
  const { themeId, brand } = useNetworkTheme();
  const [isLoading, setIsLoading] = useState(false);
  /** Year of birth still unknown on a guardian-gated domain: asked before landing. */
  const [ageGate, setAgeGate] = useState<{ accountId: string } | null>(null);
  /** Terms/privacy still owed: asked after sign-in (signals-dpg#1061). */
  const [consentGate, setConsentGate] = useState<OutstandingConsent | null>(null);
  const { countdown, restart: restartCountdown } = useResendCountdown(60);
  const [inlineError, setInlineError] = useState<{ title: string; description: string } | null>(null);
  // Someone aged 18 or under: the API holds no session for them. Forget it
  // here too (no sign-out call, no "session expired") and open the page that
  // says why.
  const refuseMinor = () => {
    endLocalSession();
    void navigate(MINOR_ACCOUNT_PATH, { replace: true });
  };

  const state = location.state as AuthState | null;
  const identifierLabel = state?.email ?? state?.phoneNumber;

  useEffect(() => {
    if (!identifierLabel) void navigate('/auth/login');
  }, [identifierLabel, navigate]);

  // Final step once verification has settled: toast
  // and land. The landing (profile form for a user with no completed profile)
  // comes from `resolvePostLoginLanding`, shared with the OIDC callback.
  const finishSignIn = async () => {
    if (!state) return;
    toast.success(state.userExists ? t('auth.toast_welcome_back') : t('auth.toast_account_created'), {
      description: state.userExists
        ? t('auth.toast_welcome_back_desc')
        : t('auth.toast_account_created_desc'),
    });
    const landing = await resolvePostLoginLanding(themeId, state.redirectTo ?? '/');
    void navigate(landing, { replace: true });
  };

  // Terms/privacy after the age: someone aged 18 or under never reaches them.
  const askConsentThenFinish = async () => {
    const outstanding = await outstandingAccountConsent(themeId, brand);
    if (outstanding) {
      setConsentGate(outstanding);
      return;
    }
    await finishSignIn();
  };

  const handleOtpComplete = async (otp: string) => {
    if (!state || !identifierLabel) return;
    setIsLoading(true);
    setInlineError(null);
    let accountId: string;
    try {
      ({ id: accountId } = await verifyOtp(getAuthIdentifier(state), otp, state.userExists ? undefined : state.name));
    } catch (err) {
      // Only a rejected code is "incorrect"; network, server and rate-limit failures say so.
      const { status, code } = readApiError(err);
      if (code === 'MINOR_ACCOUNT') {
        refuseMinor();
        return;
      }
      setInlineError(
        status === 400 || status === 401
          ? { title: t('auth.otp_incorrect_title'), description: t('auth.otp_incorrect_desc') }
          : { title: t('auth.otp_verify_failed_title', "Couldn't check your code"), description: apiErrorMessage(err, t) },
      );
      setIsLoading(false);
      return;
    }
    try {

      // Per-domain UI: block a user who already holds a profile in a domain
      // this deployment does not serve (they must use that domain's portal).
      const scope = getServedScope();
      if (scope) {
        const held = await resolveHeldDomains(scope.network);
        const gate = evaluateDomainGate(held, scope.domains);
        if (!gate.allow) {
          await signOut();
          void navigate('/auth/login', { replace: true, state: { wrongPortalDomain: gate.heldDomain } });
          return;
        }
      }

      // Persist the age/domain collected before this OTP, now that the session
      // exists. Best-effort; never blocks sign-in.
      if (state.signupExtras) {
        const { domain, age } = state.signupExtras;
        // New signup: hand the domain to profile-form-page (one-shot) and
        // persist it on the user so profile creation is restricted to it.
        if (!state.userExists) {
          setStoredSignupDomain(themeId, domain);
          try {
            await setUserDomains([domain]);
          } catch {
            // Best-effort: profile-form falls back to held items if unset.
          }
        }
        // Age exists only for guardian-gated flows. The API keeps no minor's
        // age on an account: open the refusal page instead of landing.
        if (age !== undefined) {
          try {
            const { isMinor } = await setAccountAge(accountId, age);
            if (isMinor) {
              refuseMinor();
              return;
            }
          } catch {
            toast.error(t('auth.toast_consent_persist_error', 'Could not save your consent. You may be asked again next time.'));
          }
        }
      }

      if (await needsAccountAge(accountId, themeId, null)) {
        setAgeGate({ accountId });
        return;
      }
      await askConsentThenFinish();
    } catch (err) {
      setInlineError({
        title: t('auth.post_verify_failed_title', "Couldn't finish signing in"),
        description: apiErrorMessage(err, t),
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (!state || !identifierLabel || countdown > 0) return;
    setIsLoading(true);
    setInlineError(null);
    try {
      await requestOtp(getAuthIdentifier(state));
      restartCountdown();
      toast.success(t('auth.toast_new_code_sent'), {
        description: t('auth.toast_new_code_sent_desc'),
      });
    } catch (err) {
      setInlineError({
        title: t('auth.otp_resend_error_title'),
        description: apiErrorMessage(err, t, t('auth.otp_resend_error_desc')),
      });
    } finally {
      setIsLoading(false);
    }
  };

  if (!identifierLabel) return null;

  if (ageGate) {
    return (
      <AuthShell>
        <AccountAgeGate
          inline
          accountId={ageGate.accountId}
          onAdult={() => {
            setAgeGate(null);
            void askConsentThenFinish();
          }}
          onSignOut={() => {
            void signOut();
            void navigate('/auth/login', { replace: true });
          }}
        />
      </AuthShell>
    );
  }

  return (
    <>
    {consentGate && (
      <AccountConsentGate
        outstanding={consentGate}
        onDone={() => {
          setConsentGate(null);
          void finishSignIn();
        }}
      />
    )}
    <AuthShell>
      {/* Back */}
      <button
        type="button"
        onClick={() => navigate('/auth/login')}
        className="mb-6 flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('auth.back')}
      </button>

      {/* Heading */}
      <div className="mb-8">
        <h2 className="text-2xl font-bold text-foreground">{t('auth.otp_heading')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('auth.otp_sub')}{' '}
          <span className="font-medium text-foreground">{identifierLabel}</span>
        </p>
      </div>

      {/* OTP input, left-aligned with the form column. */}
      <div className="mb-6 flex justify-start">
        <OtpInput onComplete={handleOtpComplete} disabled={isLoading} />
      </div>

      {/* Inline error */}
      {inlineError && (
        <Alert variant="destructive" className="mb-4">
          <OctagonX className="h-4 w-4" />
          <AlertTitle>{inlineError.title}</AlertTitle>
          <AlertDescription>{inlineError.description}</AlertDescription>
        </Alert>
      )}

      {isLoading && (
        <div className="flex justify-center mb-4">
          <Loader2 className="h-5 w-5 animate-spin text-primary" />
        </div>
      )}

      {/* Resend, left-aligned with the form column. */}
      <div className="text-left text-sm">
        {countdown > 0 ? (
          <p className="text-muted-foreground">{t('auth.otp_resend_countdown', { count: countdown })}</p>
        ) : (
          <button
            type="button"
            onClick={handleResendOtp}
            disabled={isLoading}
            className="text-primary hover:underline disabled:opacity-50"
          >
            {t('auth.otp_resend')}
          </button>
        )}
      </div>
    </AuthShell>
    </>
  );
}

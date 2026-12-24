import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Loader2, LockKeyhole, OctagonX, UserPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AuthShell } from '@/components/layout/auth-shell';
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PhoneInput } from '@/components/auth/phone-input';
import { toast } from 'sonner';
import { apiErrorMessage, readApiError } from '@/lib/api-error';
import { InlineFieldError, fieldErrorAria } from '@/components/forms/inline-field-error';
import { useAuth } from '@/contexts/auth-context';
import { useAuthConfig } from '@/hooks/use-auth-config';
import { useNetworkConfig } from '@/hooks/use-network-config';
import { useNetworkTheme } from '@/theme/theme-provider';
import {
  consentStatusIdentifier,
  isValidPhoneNumber,
  signupWithKeycloak,
  type AuthIdentifier,
  type LoginChannel,
} from '@/lib/auth-api';
import { fetchConsentConfigs, getConsentStatusByIdentifier } from '@/lib/consent-api';
import { buildOutstandingConsent, type OutstandingConsent } from '@/lib/consent-gate';
import { mergeConsentConfig } from '@/hooks/use-consent-config';
import { ConsentModal } from '@/components/consent/consent-modal';
import {
  clearPendingConsent,
  newConsentAttemptId,
  setPendingConsent,
} from '@/lib/pending-consent';
import { setPendingSignupExtras } from '@/lib/pending-signup-extras';
import { birthYearFromAge, isMinorFromAge } from '@/lib/guardian-consent';
import {
  MinorSignupFlow,
  MinorSignupUnavailable,
  minorSignupErrorMessage,
} from '@/components/auth/minor-signup/minor-signup-flow';
import { MinorAccountNotice } from '@/components/consent/u18/minor-account-notice';
import { setPendingChildBirthYear } from '@/lib/pending-child-profile';
import { takeMinorSignupRequest } from '@/lib/minor-account';
import { BirthYearSelect } from '@/components/consent/u18/birth-year-select';
import { getServedScope } from '@/lib/served-binding';
import type { DotNetworkDomain } from '@/engine/types';
import { formatDomainLabel } from '@/lib/domain-icons';
import { hasEmailShape } from '@/lib/email-shape';
import { SessionExpiredNotice } from './session-expired-notice';

/** Sign-up fields the API can reject, each flagged when it did. */
interface SignupServerErrors {
  name?: boolean;
  email?: boolean;
  phone?: boolean;
}

/** The sign-up fields a `400` named, or `null` when it named none. */
function signupFieldRejection(err: unknown): Required<SignupServerErrors> | null {
  const { status, fields } = readApiError(err);
  const bad = { name: Boolean(fields?.name), email: Boolean(fields?.email), phone: Boolean(fields?.phoneNumber) };
  return status === 400 && (bad.name || bad.email || bad.phone) ? bad : null;
}

/** What {@link signupFieldErrors} reads from the sign-up form. */
interface SignupFieldState {
  channel: LoginChannel;
  name: string;
  phoneNumber: string;
  email: string;
  serverFieldErrors: SignupServerErrors;
  submitAttempted: boolean;
  contactTouched: boolean;
  /** How many domains the sign-up offers; a single one is picked for the user. */
  domainChoices: number;
  domain: string;
  /** True when the picked domain asks for a birth year. */
  ageAsked: boolean;
  age: number | undefined;
}

/** `message` once Submit was pressed while `missing` holds, else `null`. */
function messageAfterSubmit(submitted: boolean, missing: boolean, message: string): string | null {
  return submitted && missing ? message : null;
}

/** The name field's message: rejected by the API, else required after a Submit. */
function signupNameError(
  f: SignupFieldState,
  required: (label: string) => string,
  invalid: (message: string) => string,
  t: TFunction,
): string | null {
  if (f.serverFieldErrors.name) {
    return invalid(t('form.invalid_format', 'Please enter a valid {{field}}.', { field: t('auth.label_name') }));
  }
  return f.submitAttempted && !f.name.trim() ? required(t('auth.label_name')) : null;
}

/** The phone or email field's message: wrong (once left) or rejected, else required after a Submit. */
function signupContactError(
  f: SignupFieldState,
  isPhone: boolean,
  contactRaw: string,
  contactValid: boolean,
  required: (label: string) => string,
  invalid: (message: string) => string,
  t: TFunction,
): string | null {
  const serverRejected = isPhone ? f.serverFieldErrors.phone : f.serverFieldErrors.email;
  const shownWrong = Boolean(contactRaw) && !contactValid && (f.contactTouched || f.submitAttempted);
  if (serverRejected || shownWrong) {
    return invalid(t(isPhone ? 'auth.toast_invalid_phone_desc' : 'auth.toast_invalid_email_desc'));
  }
  if (!f.submitAttempted || contactRaw) return null;
  return required(isPhone ? t('auth.label_mobile') : t('auth.label_email'));
}

/**
 * The sign-up form's messages: required fields after a Submit, a wrong phone
 * or email once the field is left, and fields the API rejected.
 */
function signupFieldErrors(f: SignupFieldState, t: TFunction) {
  const isPhone = f.channel === 'phone';
  const required = (label: string) => t('form.error_required', '{{label}} is required.', { label });
  const invalid = (message: string) => t('form.error_invalid', 'Invalid entry. {{message}}', { message });
  const contactRaw = isPhone ? f.phoneNumber : f.email.trim();
  const contactValid = isPhone ? isValidPhoneNumber(f.phoneNumber) : hasEmailShape(contactRaw);

  const nameError = signupNameError(f, required, invalid, t);
  const contactError = signupContactError(f, isPhone, contactRaw, contactValid, required, invalid, t);

  return {
    contactValid,
    nameError,
    contactError,
    domainError: messageAfterSubmit(f.submitAttempted, f.domainChoices > 1 && !f.domain, t('auth.select_domain_required')),
    ageError: messageAfterSubmit(f.submitAttempted, f.ageAsked && f.age === undefined, t('auth.signup_dob_required')),
  };
}

/**
 * The login screen for deployments where the API reports `authProvider:
 * 'keycloak'`. Starts with a chooser (existing user vs. new) because identity
 * lookup lives inside Keycloak.
 *
 * Sign-in is a pure hand-off: identifier entry, OTP delivery, verification and
 * the consent gates all live in Keycloak's flow (the custom OTP authenticator).
 *
 * Sign-up cannot be a hand-off: the OTP SPI is login-only (it cannot create
 * users) and Keycloak's registration form is password-based. So the API creates
 * the identity via `POST /api/v1/auth/signup`, parks the signals-only fields
 * (domain, age) against the identifier, and the person then signs in normally.
 * Provisioning applies the parked fields at that first login.
 */
export function KeycloakLoginPanel() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { t } = useTranslation();
  const { startKeycloakLogin } = useAuth();
  const { config } = useAuthConfig();
  const { themeId, brand } = useNetworkTheme();

  // Opens on sign-up when someone aged 18 or under was sent here to sign up
  // with a parent or guardian: `?signup=minor`, or the request kept across the
  // Keycloak sign-out (`lib/minor-account.ts`).
  const [minorSignupAsked, setMinorSignupAsked] = useState(
    () => searchParams.get('signup') === 'minor' || takeMinorSignupRequest(),
  );
  const [mode, setMode] = useState<'choose' | 'signup'>(minorSignupAsked ? 'signup' : 'choose');
  /** MINOR_SESSIONS_ENABLED: whether someone aged 18 or under can sign up here (#1111). */
  const minorSessionsEnabled = config?.minor_sessions_enabled === true;
  // Minor sign-up was asked for on an instance that has it off.
  const minorSignupUnavailable = minorSignupAsked && config !== undefined && !minorSessionsEnabled;
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [isSigningUp, setIsSigningUp] = useState(false);
  // A minor sign-up the login callback refused arrives as `?minor_signup_error=<CODE>`.
  const [error, setError] = useState<string | null>(() => {
    const code = searchParams.get('minor_signup_error');
    return code ? minorSignupErrorMessage({ response: { status: 409, data: { error: code } } }, t) : null;
  });
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [contactTouched, setContactTouched] = useState(false);
  // The API's per-field rejections, cleared when that field is edited.
  const [serverFieldErrors, setServerFieldErrors] = useState<SignupServerErrors>({});

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [domain, setDomain] = useState('');
  /**
   * Age derived from the birth year the user picks; day and month are never
   * collected. Undefined until a year is chosen.
   */
  const [age, setAge] = useState<number | undefined>(undefined);
  /**
   * Someone aged 18 or under picked their birth year on a guardian-gated
   * domain. No account of their own is created: they sign up on a parent or
   * guardian's account, which the guardian confirms with a code (#1111).
   */
  const [minorSignup, setMinorSignup] = useState<{ minor: AuthIdentifier; birthYear: number } | null>(null);
  /**
   * The same, where minor sign-up is off: no account is created, and the
   * notice asks a parent or guardian to sign in and create the profile.
   */
  const [minorNotice, setMinorNotice] = useState(false);
  // Set when terms/privacy need accepting before the account is created.
  const [consentGate, setConsentGate] = useState<
    (OutstandingConsent & { identifier: AuthIdentifier }) | null
  >(null);

  // RequireAuth passes the intended path as ?redirect=; it must survive the
  // round trip through Keycloak.
  const redirectTo = searchParams.get('redirect') ?? '/';

  const channels: LoginChannel[] = config?.loginChannels ?? ['phone', 'email'];
  const canSignup = config?.selfSignupAllowed === true;

  /**
   * Identifier channel for the new account. Phone is the default; a signup may
   * use either channel the instance allows.
   */
  const [signupChannel, setSignupChannel] = useState<LoginChannel>('phone');

  // The config arrives after first paint, so the default may be a channel this
  // instance does not run.
  useEffect(() => {
    if (config && !config.loginChannels.includes(signupChannel)) {
      setSignupChannel(config.loginChannels[0]);
    }
  }, [config, signupChannel]);

  /**
   * Domain options come from the served network's own schema, so a signup can
   * only name a domain the network defines (the API validates again). React
   * Query keeps the last good config across a failed refetch, so a blip cannot
   * empty the list `guardian_consent_required` is read from. Disabled outside
   * signup mode.
   */
  const {
    data: networkConfig,
    isLoading: domainsLoading,
    isError: domainsError,
    refetch: refetchNetworkConfig,
  } = useNetworkConfig(mode === 'signup' ? themeId : null);
  const networkDomains = useMemo(() => networkConfig?.domains ?? [], [networkConfig]);

  // Memoised so the auto-select effect below has a stable dependency.
  const servedScope = useMemo(() => getServedScope(), []);
  const domainOptions = useMemo(
    () =>
      servedScope
        ? networkDomains.filter((d) => servedScope.domains.includes(d.id))
        : networkDomains,
    [servedScope, networkDomains],
  );

  // Exactly one served domain: auto-select it and hide the picker. This lets
  // `handleSignup` reach the gated-domain branch; that branch is enforced by a
  // separate guard there (a gated domain rejects a missing age).
  useEffect(() => {
    if (domainOptions.length === 1 && !domain) {
      setDomain(domainOptions[0].id);
    }
  }, [domainOptions, domain]);

  /**
   * Whether the chosen domain is guardian-gated; only then is a birth year
   * asked for. Resolves to false while the network config
   * is loading, which just hides the field. `handleSignup` re-reads the flag
   * from the resolved domain entry before deciding the U18 gate.
   */
  const selectedDomainIsGated =
    networkDomains.find((d) => d.id === domain)?.guardian_consent_required ?? false;

  /**
   * The picker unmounts when the domain is not gated and `BirthYearSelect` owns
   * the year, so clear a stale age whenever the field is off screen; what is
   * submitted is always what is displayed.
   */
  useEffect(() => {
    if (!selectedDomainIsGated) setAge(undefined);
  }, [selectedDomainIsGated]);

  /**
   * Clears the busy flags when the page is restored from the bfcache (Back
   * after the Keycloak redirect), which would otherwise leave every choice
   * disabled. `pageshow` with `persisted: true` is the only signal for a
   * bfcache restore. Not reproducible under `vite dev`, whose HMR socket makes
   * the page ineligible for the bfcache.
   */
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setIsRedirecting(false);
      setIsSigningUp(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  const handleSignIn = async (consentAttempt?: string) => {
    setIsRedirecting(true);
    setError(null);
    try {
      await startKeycloakLogin(redirectTo, consentAttempt);
      // On success the browser navigates to Keycloak and never gets here.
    } catch (err) {
      setIsRedirecting(false);
      setError(apiErrorMessage(err, t, t('auth.oidc_error_desc')));
    }
  };

  /**
   * The selected domain's entry in the loaded list, or null after telling the
   * user why. A miss must block rather than fall through: treating "not in the
   * list" as "not gated" would let a failed refetch switch off the U18 gate.
   */
  const resolveSelectedDomain = (): DotNetworkDomain | null => {
    // Mid-fetch: report "still loading" and let the in-flight request finish.
    if (domainsLoading) {
      toast.error(t('auth.signup_options_loading'));
      return null;
    }

    const meta = domain ? networkDomains.find((d) => d.id === domain) : undefined;
    if (meta) return meta;

    if (domainsError) {
      // Transient: retry so the next attempt can recover without a reload.
      refetchNetworkConfig();
      toast.error(t('auth.signup_options_unavailable'));
    } else if (domainOptions.length === 0) {
      // Loaded but nothing selectable is a config problem (no domains, or
      // VITE_SERVED_BINDINGS names an undefined one); retrying cannot fix it.
      toast.error(t('auth.signup_options_unavailable'));
    } else {
      // Shown under the domain buttons.
      document.getElementById('signup-domain')?.querySelector('button')?.focus();
    }
    return null;
  };

  const { contactValid, nameError, contactError, domainError, ageError } = signupFieldErrors(
    {
      channel: signupChannel,
      name,
      phoneNumber,
      email,
      serverFieldErrors,
      submitAttempted,
      contactTouched,
      domainChoices: domainOptions.length,
      domain,
      ageAsked: selectedDomainIsGated,
      age,
    },
    t,
  );

  const handleSignup = async () => {
    setError(null);
    setSubmitAttempted(true);

    if (!name.trim()) {
      document.getElementById('signup-name')?.focus();
      return;
    }
    // The API takes `z.email()`, so catch a malformed address here.
    if (!contactValid) {
      document.getElementById(`signup-${signupChannel}`)?.focus();
      return;
    }
    // A signup must carry a domain: `domain` is optional on POST /auth/signup,
    // and without one the single-domain lock never binds and the U18 branch
    // below is skipped.
    const selectedDomainMeta = resolveSelectedDomain();
    if (!selectedDomainMeta) return;

    // Normalise once and use it everywhere: the server only trims it, so a
    // non-E.164 phone here would not match the Keycloak token at first login.
    const identifier: AuthIdentifier =
      signupChannel === 'phone' ? { phoneNumber } : { email: email.trim() };

    // Read from the resolved entry, not the render-time flag, which falls back
    // to `false` for an unknown domain.
    const domainIsGated = selectedDomainMeta.guardian_consent_required === true;

    // On a gated domain the age must be known before the account exists; the
    // field is optional in the form, so an unpicked year would sign a minor up
    // as an adult.
    if (domainIsGated && age === undefined) {
      document.getElementById('signup-dob-year')?.focus();
      return;
    }

    // Someone aged 18 or under cannot hold an account: they sign up on a
    // parent or guardian's account instead. The year is kept on this device so
    // the profile form opens with it filled in. The server refuses a minor's
    // age on `/auth/signup` anyway (`USE_MINOR_SIGNUP`).
    if (domainIsGated && age !== undefined && isMinorFromAge(age)) {
      startMinorSignupFlow(identifier, age);
      return;
    }

    setIsSigningUp(true);
    // Terms/privacy must be accepted before the account is created. If the
    // gate opens, `handleConsentAccept` resumes here.
    const gated = await openConsentGateIfNeeded(identifier);
    if (gated) {
      setIsSigningUp(false);
      return;
    }
    await createAccountAndSignIn(identifier);
  };

  /**
   * Consent pre-check. Returns true when the modal is showing and signup
   * should pause. Fails open: a consent-service blip must not block
   * registration; the user is re-prompted on their next login.
   */
  const openConsentGateIfNeeded = async (identifier: AuthIdentifier): Promise<boolean> => {
    try {
      // Canonical E.164, or the exact-match lookup misses and re-prompts.
      const identifierParam = consentStatusIdentifier(identifier);

      const [consentStatus, configEntries] = await Promise.all([
        getConsentStatusByIdentifier({ network: themeId, ...identifierParam }),
        fetchConsentConfigs(themeId),
      ]);

      const networkDefault = configEntries.find((e) => e.brand === null);
      if (!networkDefault) return false;

      const brandEntry =
        brand && brand !== 'standard' ? configEntries.find((e) => e.brand === brand) : undefined;
      const mergedConfig = mergeConsentConfig(networkDefault.schema, brandEntry?.schema);

      const outstanding = buildOutstandingConsent({
        config: mergedConfig,
        network: themeId,
        brand,
        source: 'signup',
        accepted: consentStatus.statuses,
        // No variant: `status-by-identifier` is unauthenticated and does not
        // report one, so this is always the adult set. A minor never reaches
        // it: they are asked to hand over to a parent or guardian.
      });
      if (!outstanding) return false;

      setConsentGate({ ...outstanding, identifier });
      return true;
    } catch {
      // Fail open.
      return false;
    }
  };

  /**
   * Accepted in the modal. The accept endpoint is authenticated, so park the
   * acceptance for the callback page to flush once the session exists.
   */
  const handleConsentAccept = async () => {
    if (!consentGate) return;
    const { pendingConsent, identifier } = consentGate;
    // Bind the parked acceptance to this login: the id travels in the OIDC
    // `state`, so only this redirect's callback can consume it and an abandoned
    // round trip on a shared device is never written against the next user.
    const consentAttempt = newConsentAttemptId();
    if (consentAttempt) {
      setPendingConsent(pendingConsent, consentAttempt);
    } else {
      // No CSPRNG, so the acceptance cannot be bound. Park nothing (and drop
      // anything already parked); the gate re-prompts once signed in.
      clearPendingConsent();
    }
    setConsentGate(null);
    setIsSigningUp(true);
    await createAccountAndSignIn(identifier, consentAttempt ?? undefined);
  };

  const startMinorSignupFlow = (identifier: AuthIdentifier, minorAge: number) => {
    const birthYear = birthYearFromAge(minorAge);
    // Minor sign-up parks it for the child once their name is known (the flow).
    if (minorSessionsEnabled) setMinorSignup({ minor: identifier, birthYear });
    else {
      setPendingChildBirthYear(birthYear);
      setMinorNotice(true);
    }
  };

  /** Back to the first choice, for a parent or guardian to sign in. */
  const leaveMinorNotice = () => {
    setMinorNotice(false);
    setMinorSignupAsked(false);
    setMode('choose');
  };

  const createAccountAndSignIn = async (identifier: AuthIdentifier, consentAttempt?: string) => {
    try {
      const result = await signupWithKeycloak({
        name: name.trim(),
        ...identifier,
        ...(domain ? { domain } : {}),
        ...(age !== undefined ? { age } : {}),
      });

      // Also park the fields client-side for the callback to write over an
      // authenticated session: the server's Redis stash has a 30-minute TTL and
      // fails silently. Both writes are idempotent.
      if (domain) {
        setPendingSignupExtras({ domain, ...(age !== undefined ? { age } : {}) });
      }

      // An identifier that is already taken needs no different action: sign in.
      toast.success(
        result.alreadyRegistered
          ? t('auth.signup_existing_title')
          : t('auth.signup_created_title'),
        {
          description: result.alreadyRegistered
            ? t('auth.signup_existing_desc')
            : t('auth.signup_created_desc'),
        }
      );
      await handleSignIn(consentAttempt);
    } catch (err) {
      const bad = signupFieldRejection(err);
      if (readApiError(err).code === 'USE_MINOR_SIGNUP' && age !== undefined) {
        startMinorSignupFlow(identifier, age);
      } else if (bad) {
        setServerFieldErrors(bad);
      } else {
        setError(apiErrorMessage(err, t, t('auth.oidc_error_desc')));
      }
    } finally {
      setIsSigningUp(false);
    }
  };

  const busy = isRedirecting || isSigningUp;

  const modeBody =
    mode === 'choose' ? (
      <div className="space-y-3">
        <ChoiceCard
          icon={<LockKeyhole className="size-5" />}
          title={t('auth.choose_existing_title')}
          description={t('auth.choose_existing_desc')}
          emphasised
          disabled={busy}
          busy={isRedirecting}
          onClick={() => {
            void handleSignIn();
          }}
        />

        {canSignup && (
          <ChoiceCard
            icon={<UserPlus className="size-5" />}
            title={t('auth.choose_new_title')}
            description={t('auth.choose_new_desc')}
            disabled={busy}
            onClick={() => {
              setError(null);
              setMode('signup');
            }}
          />
        )}

        {/* Invite-only instance: shown on arrival, before any identifier is
            entered, so it must not say the account was looked up and not
            found (`auth.signup_disabled_message`). */}
        {!canSignup && (
          <p className="pt-1 text-sm text-muted-foreground">
            {t('auth.signup_invite_only')}
          </p>
        )}
      </div>
    ) : (
      <div className="space-y-4">
        {/* Hidden when the instance runs a single channel. */}
        {channels.length > 1 && (
          <div className="flex rounded-full border border-border bg-muted p-1 text-sm">
            {channels.map((c) => (
              <button
                key={c}
                type="button"
                disabled={busy}
                onClick={() => {
                  setSignupChannel(c);
                  setError(null);
                }}
                className={[
                  'flex-1 rounded-full py-1.5 font-medium transition-colors capitalize',
                  signupChannel === c
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                ].join(' ')}
              >
                {c}
              </button>
            ))}
          </div>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="signup-name">{t('auth.label_name')}</Label>
          <Input
            id="signup-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setServerFieldErrors((prev) => ({ ...prev, name: false }));
            }}
            placeholder={t('auth.placeholder_name')}
            autoComplete="name"
            {...fieldErrorAria('signup-name-error', nameError)}
          />
          <InlineFieldError id="signup-name-error" message={nameError} />
        </div>

        {signupChannel === 'phone' ? (
          <div className="space-y-1.5">
            <Label htmlFor="signup-phone">{t('auth.label_mobile')}</Label>
            <PhoneInput
              id="signup-phone"
              value={phoneNumber}
              onChange={(v) => {
                setPhoneNumber(v);
                setServerFieldErrors((prev) => ({ ...prev, phone: false }));
              }}
              onBlur={() => setContactTouched(true)}
              invalid={Boolean(contactError)}
              describedBy="signup-contact-error"
            />
            <InlineFieldError id="signup-contact-error" message={contactError} />
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor="signup-email">{t('auth.label_email')}</Label>
            <Input
              id="signup-email"
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setServerFieldErrors((prev) => ({ ...prev, email: false }));
              }}
              onBlur={() => setContactTouched(true)}
              placeholder={t('auth.placeholder_email')}
              autoComplete="email"
              {...fieldErrorAria('signup-contact-error', contactError)}
            />
            <InlineFieldError id="signup-contact-error" message={contactError} />
          </div>
        )}

        {/* Shown only for more than one served domain. */}
        {domainOptions.length > 1 && (
          <div className="space-y-1.5">
            <Label className="text-sm font-medium">{t('auth.label_domain')}</Label>
            {/* Segmented toggle. */}
            <fieldset
              id="signup-domain"
              {...fieldErrorAria('signup-domain-error', domainError)}
              className="flex flex-wrap gap-1 rounded-full border border-border bg-muted p-1 text-sm"
            >
              {domainOptions.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setDomain(d.id)}
                  disabled={busy}
                  className={[
                    'flex-1 rounded-full py-1.5 px-3 font-medium transition-colors capitalize whitespace-nowrap',
                    domain === d.id
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  ].join(' ')}
                >
                  {formatDomainLabel(d.id, networkDomains)}
                </button>
              ))}
            </fieldset>
            <InlineFieldError id="signup-domain-error" message={domainError} />
          </div>
        )}

        {/* Only a guardian-gated domain needs an age; only the year is
            collected. */}
        {selectedDomainIsGated && (
          <div className="space-y-1.5">
            <Label htmlFor="signup-dob-year">{t('auth.signup_dob_label_ym')}</Label>
            <BirthYearSelect idPrefix="signup-dob" onChange={setAge} error={ageError} />
            <p className="text-xs text-muted-foreground">{t('auth.signup_dob_hint')}</p>
          </div>
        )}

        <Button
          className="w-full"
          disabled={busy}
          onClick={() => {
            void handleSignup();
          }}
        >
          <SignupButtonLabel busy={busy} isSigningUp={isSigningUp} t={t} />
        </Button>
      </div>
    );

  /** The minor notices, the minor sign-up, or the chosen mode's body. */
  const renderPanel = () => {
    if (minorNotice) return <MinorAccountNotice minorSignup={false} onRestart={leaveMinorNotice} />;
    if (minorSignupUnavailable) return <MinorSignupUnavailable onRestart={leaveMinorNotice} />;
    if (minorSignup && domain) {
      return (
        <MinorSignupFlow
          minor={minorSignup.minor}
          initialName={name.trim()}
          birthYear={minorSignup.birthYear}
          network={themeId}
          domain={domain}
          channels={channels}
          onSignIn={() => {
            void handleSignIn();
          }}
          onRestart={() => {
            setMinorSignup(null);
            setMode('choose');
          }}
        />
      );
    }
    return modeBody;
  };

  return (
    <>
      {consentGate && (
        <ConsentModal
          open={true}
          mode="gate"
          initialTab="privacy"
          config={consentGate.config}
          variant={consentGate.variant}
          onAccept={() => {
            void handleConsentAccept();
          }}
        />
      )}
      <AuthShell>
      <button
        type="button"
        onClick={() => {
          if (minorSignup) setMinorSignup(null);
          else if (minorNotice || minorSignupUnavailable) leaveMinorNotice();
          else if (mode === 'signup') setMode('choose');
          else void navigate('/');
        }}
        className="mb-6 flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('auth.back')}
      </button>

      <SessionExpiredNotice />

      <div className="mb-6">
        <h2 className="text-3xl font-bold text-foreground">
          {panelHeading(t, minorSignup !== null, mode)}
        </h2>
        <p className="mt-1.5 text-sm text-muted-foreground">
          {mode === 'signup' ? t('auth.signup_sub') : t('auth.choose_sub')}
        </p>
      </div>

      {error && (
        <Alert variant="destructive" className="mb-4">
          <OctagonX className="size-4" />
          <AlertTitle>{t('auth.oidc_error_title')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {renderPanel()}
      </AuthShell>
    </>
  );
}

/** The panel heading: the minor sign-up's, sign-up's or sign-in's. */
function panelHeading(t: TFunction, minorSignup: boolean, mode: 'choose' | 'signup'): string {
  if (minorSignup) return t('minor_signup.heading', 'Sign up with a parent or guardian');
  return mode === 'signup' ? t('auth.heading_create_account') : t('auth.heading_welcome_back');
}

/** The create-account button's label, with a spinner while busy. */
function SignupButtonLabel({
  busy,
  isSigningUp,
  t,
}: Readonly<{ busy: boolean; isSigningUp: boolean; t: TFunction }>) {
  if (!busy) return <>{t('auth.cta_create_account')}</>;
  return (
    <>
      <Loader2 className="size-4 animate-spin" />
      {isSigningUp ? t('auth.signup_submitting') : t('auth.oidc_redirecting')}
    </>
  );
}

/**
 * One of the two entry choices. A button, not a link: both choices do work
 * (redirect to Keycloak, or swap the panel).
 */
function ChoiceCard({
  icon,
  title,
  description,
  emphasised = false,
  disabled,
  busy = false,
  onClick,
}: Readonly<{
  icon: React.ReactNode;
  title: string;
  description: string;
  emphasised?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
}>) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full items-center gap-4 rounded-xl border px-4 py-4 text-left transition-colors disabled:opacity-60 ${
        emphasised
          ? 'border-primary/60 hover:border-primary'
          : 'border-border hover:border-foreground/30'
      }`}
    >
      <span
        className={`flex size-10 shrink-0 items-center justify-center rounded-lg ${
          emphasised ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
        }`}
      >
        {icon}
      </span>

      <span className="min-w-0 flex-1">
        <span className="block font-semibold text-foreground">{title}</span>
        <span className="mt-0.5 block text-sm text-muted-foreground">{description}</span>
      </span>

      <span
        className={`flex size-9 shrink-0 items-center justify-center rounded-full ${
          emphasised ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'
        }`}
      >
        {busy ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <ArrowRight className="size-4" />
        )}
      </span>
    </button>
  );
}

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { takePendingWrongPortal } from '@/lib/pending-wrong-portal';

/**
 * The post-login completion steps the OTP flow performs in `otp-page.tsx` but
 * the OIDC callback originally did not — gaps G3 (durable domains/age), G4 (the
 * U18 guardian gate) and G7 (the wrong-portal domain gate) of
 * docs/superpowers/plans/2026-07-31-replace-better-auth-with-keycloak.md.
 *
 * These assert the callback's *orchestration*: which steps run, in what order,
 * and what stops the user landing. The children (guardian flow, consent modal)
 * and the pure helpers have their own tests.
 */

const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigate,
}));

vi.mock('@/hooks/use-auth-config', () => ({
  useAuthConfig: () => ({
    config: {
      selfSignupAllowed: true,
      loginChannels: ['phone', 'email'],
      authProvider: 'keycloak',
      keycloak: { url: 'http://kc', realm: 'bluedots', clientId: 'signals-ui' },
    },
    isLoading: false,
    isKeycloakLogin: true,
  }),
}));

/**
 * The escape hatch from #688/#753 now runs through the BFF client: `oidcLogout`
 * lived in the OIDC client this change removes, and `endBffSession` is its
 * replacement — it destroys the server session AND hands off to Keycloak's
 * end-session endpoint, so a switch cannot leave a live `sid` behind.
 */
const endBffSession = vi.fn(async () => true);
const startBffLogin = vi.fn();
vi.mock('@/lib/bff-session', async (orig) => ({
  ...(await orig<typeof import('@/lib/bff-session')>()),
  endBffSession: () => endBffSession(),
  startBffLogin: (...a: unknown[]) => startBffLogin(...a),
}));

const completeKeycloakLogin = vi.fn(async (): Promise<unknown> => ({ id: 'user-1' }));
const signOut = vi.fn(async () => {});
const endLocalSession = vi.fn();
vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ completeKeycloakLogin, signOut, endLocalSession }),
}));

vi.mock('@/theme/theme-provider', () => ({
  useNetworkTheme: () => ({ themeId: 'blue_dot', brand: 'standard' }),
}));

// ── the seams under test ───────────────────────────────────────────────────
let servedScope: { network: string; domains: string[] } | null = null;
vi.mock('@/lib/served-binding', () => ({ getServedScope: () => servedScope }));

const resolveHeldDomains = vi.fn(async () => [] as string[]);
vi.mock('@/lib/domain-gate', async (orig) => ({
  ...(await orig<typeof import('@/lib/domain-gate')>()),
  resolveHeldDomains: () => resolveHeldDomains(),
}));

/**
 * The U18 gate is domain-scoped: only a domain with
 * `guardian_consent_required` routes through the guardian flow, so a provider
 * is never asked for a date of birth. `seeker` is gated here, `provider` is not.
 */
const fetchNetworkConfig = vi.fn(async () => ({
  id: 'blue_dot',
  domains: [
    { id: 'seeker', guardian_consent_required: true },
    { id: 'provider', guardian_consent_required: false },
  ],
}));
vi.mock('@/lib/network-api', () => ({
  fetchNetworkConfig: () => fetchNetworkConfig(),
}));

const takePendingSignupExtras =
  vi.fn<() => { domain: string; age?: number } | null>(() => null);
vi.mock('@/lib/pending-signup-extras', () => ({
  takePendingSignupExtras: () => takePendingSignupExtras(),
}));


const setUserDomains = vi.fn(async (_domains: string[]) => ['seeker']);
vi.mock('@/lib/user-api', () => ({ setUserDomains: (d: string[]) => setUserDomains(d) }));

const setStoredSignupDomain = vi.fn();
vi.mock('@/lib/signup-domain', () => ({
  setStoredSignupDomain: (n: string, d: string) => setStoredSignupDomain(n, d),
}));

const submitU18Dob = vi.fn(async (_accountId: string, _age: number) => ({ isMinor: false }));
const getU18Status = vi.fn(async () => ({ ageKnown: false, isMinor: false }));
vi.mock('@/lib/account-api', () => ({
  getAccountAge: () => getU18Status(),
  setAccountAge: (id: string, age: number) => submitU18Dob(id, age),
}));
const getConsentStatus = vi.fn(async (): Promise<unknown> => null);
vi.mock('@/lib/consent-gate', async (orig) => ({
  ...(await orig<typeof import('@/lib/consent-gate')>()),
  loadOutstandingConsent: () => getConsentStatus(),
}));

vi.mock('@/components/consent/u18/account-age-gate', () => ({
  AccountAgeGate: (props: { onAdult: () => void; onSignOut: () => void }) => (
    <div data-testid="account-age-gate">
      <button type="button" onClick={props.onAdult}>
        adult
      </button>
      <button type="button" onClick={props.onSignOut}>
        age gate logout
      </button>
    </div>
  ),
}));

vi.mock('@/components/consent/account-consent-gate', () => ({
  AccountConsentGate: (props: { onDone: () => void }) => (
    <button type="button" data-testid="consent-modal" onClick={props.onDone}>
      accept
    </button>
  ),
}));

vi.mock('@/components/layout/auth-shell', () => ({
  AuthShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// #558: the first-time-login profile check the callback now shares with the OTP
// page. Default (set in beforeEach) is a live profile, so tests that are not
// about the redirect land normally.
const fetchMyProfilesLite = vi.fn();
vi.mock('@/lib/login-profiles', () => ({
  fetchMyProfilesLite: (networkId: string) => fetchMyProfilesLite(networkId),
}));

const { OidcCallbackPage } = await import('../oidc-callback-page');

/**
 * Point the page at a callback URL.
 *
 * The code exchange happens on the API now (AUTH-VULN-03/04), so the page no
 * longer gets `returnTo` back from a client-side exchange — the BFF hands it
 * back as a query parameter on the redirect it sends the browser to. That URL
 * is the page's only input, which is what this sets up.
 */
function setCallbackUrl(search: string): void {
  window.history.replaceState({}, '', `/auth/callback${search}`);
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <OidcCallbackPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  servedScope = null;
  resolveHeldDomains.mockResolvedValue([]);
  takePendingSignupExtras.mockReturnValue(null);
  setUserDomains.mockResolvedValue(['seeker']);
  submitU18Dob.mockResolvedValue({ isMinor: false });
  // Default: a resolved ADULT, so tests that are not about the age gate never
  // trip it. `ageKnown: false` is a gating condition (an unknown age must
  // be captured), so leaving it as the default would hold every test there.
  getU18Status.mockResolvedValue({ ageKnown: true, isMinor: false });
  getConsentStatus.mockResolvedValue(null);
  setCallbackUrl('?returnTo=%2Fdashboard');
  // A completed profile → no #376 redirect, so existing expectations hold.
  fetchMyProfilesLite.mockResolvedValue([
    { item_id: 'p1', item_domain: 'seeker', lifecycle_status: 'live' },
  ]);
  localStorage.clear();
});

describe('G7 — wrong-portal domain gate', () => {
  it('signs a user out and bounces them when they hold an unserved domain', async () => {
    servedScope = { network: 'blue_dot', domains: ['seeker'] };
    resolveHeldDomains.mockResolvedValue(['provider']);

    renderPage();

    await waitFor(() => expect(signOut).toHaveBeenCalled());
    expect(navigate).toHaveBeenCalledWith('/auth/login', {
      replace: true,
      state: { wrongPortalDomain: 'provider' },
    });
    // Nothing may be written for a user who is being turned away.
    expect(setUserDomains).not.toHaveBeenCalled();
    expect(getU18Status).not.toHaveBeenCalled();
  });

  /**
   * The regression this file previously could not see: `signOut` is mocked as
   * an instantly-resolving fn here, but under Keycloak it hands off to
   * `signoutRedirect()` — a full-page navigation whose promise never settles.
   * Everything after that await, including the `navigate` carrying
   * `wrongPortalDomain`, never runs, and Keycloak returns the browser to the
   * site root with a fresh document that has no router state. The user was
   * bounced with no explanation.
   *
   * So the reason must be parked BEFORE `signOut` is awaited. Modelled here
   * with a `signOut` that never resolves, which is what actually happens.
   */
  it('parks the reason before signing out, so a never-returning signOut still explains itself', async () => {
    servedScope = { network: 'blue_dot', domains: ['provider'] };
    resolveHeldDomains.mockResolvedValue(['seeker']);
    signOut.mockImplementationOnce(() => new Promise<void>(() => {}));

    renderPage();

    await waitFor(() => expect(signOut).toHaveBeenCalled());
    expect(navigate).not.toHaveBeenCalledWith('/auth/login', expect.anything());
    expect(takePendingWrongPortal()).toBe('seeker');
  });

  it('lands a user who holds only served domains', async () => {
    servedScope = { network: 'blue_dot', domains: ['seeker'] };
    resolveHeldDomains.mockResolvedValue(['seeker']);

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
    expect(signOut).not.toHaveBeenCalled();
  });

  it('is skipped entirely when the deployment has no served scope', async () => {
    servedScope = null;

    renderPage();

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(resolveHeldDomains).not.toHaveBeenCalled();
  });
});

describe('G3 — durable domains/age write', () => {
  it('persists the parked domain and hands it to the profile form', async () => {
    takePendingSignupExtras.mockReturnValue({ domain: 'seeker' });

    renderPage();

    await waitFor(() => expect(setUserDomains).toHaveBeenCalledWith(['seeker']));
    expect(setStoredSignupDomain).toHaveBeenCalledWith('blue_dot', 'seeker');
  });

  it('persists the age when one was captured', async () => {
    takePendingSignupExtras.mockReturnValue({ domain: 'seeker', age: 15 });

    renderPage();

    await waitFor(() =>
      expect(submitU18Dob).toHaveBeenCalledWith('user-1', 15)
    );
  });

  it('does not submit an age for an ungated signup that captured none', async () => {
    takePendingSignupExtras.mockReturnValue({ domain: 'provider' });

    renderPage();

    await waitFor(() => expect(setUserDomains).toHaveBeenCalled());
    expect(submitU18Dob).not.toHaveBeenCalled();
  });

  it('still lands the user when the domain write fails', async () => {
    // Best-effort: profile-form falls back to held items if unset.
    takePendingSignupExtras.mockReturnValue({ domain: 'seeker' });
    setUserDomains.mockRejectedValue(new Error('network'));

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
  });

  it('still lands the user when the age write fails', async () => {
    takePendingSignupExtras.mockReturnValue({ domain: 'seeker', age: 15 });
    submitU18Dob.mockRejectedValue(new Error('network'));

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
  });

  it('writes nothing for a returning user with nothing parked', async () => {
    takePendingSignupExtras.mockReturnValue(null);

    renderPage();

    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(setUserDomains).not.toHaveBeenCalled();
    expect(submitU18Dob).not.toHaveBeenCalled();
  });
});

describe('G4 — year-of-birth gate after sign-in', () => {
  // The gate keys on the domain of a profile the user already holds, mirroring
  // how home-page derives the domain from the active profile.
  beforeEach(() => {
    resolveHeldDomains.mockResolvedValue(['seeker']);
  });

  it('asks a user with no stored age for their year of birth BEFORE navigating anywhere', async () => {
    // The Keycloak chooser has no pre-login step to collect it, so the
    // callback asks here. Aggregator-onboarded users often have no age.
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });

    renderPage();

    await screen.findByTestId('account-age-gate');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('lands an adult once the year is given', async () => {
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'adult' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true }));
  });

  it('signing out of the step returns to the login page', async () => {
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'age gate logout' }));
    expect(signOut).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/auth/login', { replace: true });
  });

  it('never asks a provider for a date of birth', async () => {
    // `provider` has guardian_consent_required: false, so an unknown age is not
    // a reason to hold them.
    resolveHeldDomains.mockResolvedValue(['provider']);
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
    expect(screen.queryByTestId('account-age-gate')).toBeNull();
  });

  it('does not gate a user with no profile yet — there is no domain to judge', async () => {
    // Asked later, at profile creation, once they pick a domain.
    resolveHeldDomains.mockResolvedValue([]);
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
    expect(fetchNetworkConfig).not.toHaveBeenCalled();
  });

  it('does not ask once an age is stored', async () => {
    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
    expect(screen.queryByTestId('account-age-gate')).toBeNull();
  });

  it('falls through and lands the user when the status lookup fails', async () => {
    // The server-side go-live gate is the real fail-closed control.
    getU18Status.mockRejectedValue(new Error('status down'));

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
  });

  it('asks the year before the terms and privacy screens', async () => {
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });

    renderPage();

    await screen.findByTestId('account-age-gate');
    expect(screen.queryByTestId('consent-modal')).toBeNull();
    expect(getConsentStatus).not.toHaveBeenCalled();
  });

  it('asks terms and privacy after an adult gives the year, then lands', async () => {
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });
    getConsentStatus.mockResolvedValue({ config: {}, variant: 'adult', pendingConsent: { network: 'blue_dot', brand: null, items: [] } });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'adult' }));
    fireEvent.click(await screen.findByTestId('consent-modal'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true }));
  });
});

describe('terms and privacy after sign-in (signals-dpg#1061)', () => {
  it('shows the gate when documents are owed, and lands once it is done', async () => {
    getConsentStatus.mockResolvedValue({ config: {}, variant: 'adult', pendingConsent: { network: 'blue_dot', brand: null, items: [] } });

    renderPage();

    fireEvent.click(await screen.findByTestId('consent-modal'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true }));
  });

  it('lands when the read of what is owed fails', async () => {
    getConsentStatus.mockRejectedValue(new Error('down'));

    renderPage();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true }));
    expect(screen.queryByTestId('consent-modal')).toBeNull();
  });
});

describe('MINOR_ACCOUNT — someone aged 18 or under signs in', () => {
  it('opens the refusal page, not an error, and forgets the session here', async () => {
    completeKeycloakLogin.mockRejectedValueOnce({
      response: {
        status: 403,
        data: { code: 'MINOR_ACCOUNT', error: 'Forbidden', message: 'RAW-API-ENGLISH' },
      },
    });
    renderPage();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/auth/minor', { replace: true }));
    expect(endLocalSession).toHaveBeenCalled();
    expect(screen.queryByText(/RAW-API-ENGLISH/)).toBeNull();
    expect(startBffLogin).not.toHaveBeenCalled();
  });
});

describe('ordering', () => {
  it('applies the parked age before checking U18 status', async () => {
    // Otherwise a fresh minor's age is not yet stored and the gate reports
    // isMinor:false, silently skipping the guardian capture.
    const order: string[] = [];
    takePendingSignupExtras.mockReturnValue({ domain: 'seeker', age: 15 });
    submitU18Dob.mockImplementation(async () => {
      order.push('submitU18Dob');
      return { isMinor: false };
    });
    getU18Status.mockImplementation(async () => {
      order.push('getU18Status');
      return { ageKnown: true, isMinor: false };
    });

    renderPage();

    await waitFor(() => expect(getU18Status).toHaveBeenCalled());
    expect(order).toEqual(['submitU18Dob', 'getU18Status']);
  });

  it('runs the domain gate before any write', async () => {
    const order: string[] = [];
    servedScope = { network: 'blue_dot', domains: ['seeker'] };
    resolveHeldDomains.mockImplementation(async () => {
      order.push('domainGate');
      return [];
    });
    takePendingSignupExtras.mockReturnValue({ domain: 'seeker' });
    setUserDomains.mockImplementation(async () => {
      order.push('setUserDomains');
      return ['seeker'];
    });

    renderPage();

    await waitFor(() => expect(setUserDomains).toHaveBeenCalled());
    expect(order).toEqual(['domainGate', 'setUserDomains']);
  });
});

/**
 * #558 — the #376 first-time-login profile redirect, which previously lived
 * only in `otp-page.tsx` and so never ran under `AUTH_PROVIDER=keycloak`.
 * The decision itself is `resolvePostLoginRedirect` (unit-tested separately);
 * these assert the callback *applies* it, and that it composes correctly with
 * the gates that can hold a user before landing.
 */
describe('#558 — first-time-login profile redirect', () => {
  it('sends a user with no profiles to the create page instead of the return url', async () => {
    fetchMyProfilesLite.mockResolvedValue([]);

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/profile/new', { replace: true })
    );
    // The redirect takes precedence over returnTo — a user with no completed
    // profile can't act on a deep link anyway.
    expect(navigate).not.toHaveBeenCalledWith('/dashboard', { replace: true });
  });

  it('sends a user whose profiles are all draft to the edit page', async () => {
    fetchMyProfilesLite.mockResolvedValue([
      { item_id: 'draft1', item_domain: 'seeker', lifecycle_status: 'draft' },
    ]);

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/profile/draft1/edit', { replace: true })
    );
  });

  it('leaves a user with a completed profile on the normal landing', async () => {
    fetchMyProfilesLite.mockResolvedValue([
      { item_id: 'p1', item_domain: 'seeker', lifecycle_status: 'live' },
    ]);

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
  });

  it('still lands the user when the profile lookup fails — never blocks sign-in', async () => {
    fetchMyProfilesLite.mockRejectedValue(new Error('network down'));

    renderPage();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/dashboard', { replace: true })
    );
  });

  it('asks a missing year of birth FIRST, rather than the profile form', async () => {
    // The gate keys on a domain the user already holds, so it needs one — as in
    // the G4 block above.
    resolveHeldDomains.mockResolvedValue(['seeker']);
    fetchMyProfilesLite.mockResolvedValue([]);
    getU18Status.mockResolvedValue({ ageKnown: false, isMinor: false });

    renderPage();

    await screen.findByTestId('account-age-gate');
    expect(navigate).not.toHaveBeenCalledWith('/profile/new', { replace: true });
  });

  it('resolves the landing only after the session exists — an authenticated read', async () => {
    const order: string[] = [];
    completeKeycloakLogin.mockImplementation(async () => {
      order.push('session');
      return { id: 'user-1' };
    });
    fetchMyProfilesLite.mockImplementation(async () => {
      order.push('profiles');
      return [];
    });

    renderPage();

    await waitFor(() => expect(fetchMyProfilesLite).toHaveBeenCalled());
    expect(order).toEqual(['session', 'profiles']);
  });

  describe('cross-app sign-in (#753)', () => {
    /** Fails the exchange with an API error carrying `code` + `message`. */
    function rejectWith(code: string, message: string) {
      completeKeycloakLogin.mockRejectedValue({
        response: { data: { code, message } },
      });
    }

    it('ENDS the session when the caller is an aggregator account', async () => {
      // "Back to sign in" is a loop: Keycloak's SSO cookie is still valid, so
      // the login page returns the same identity and the same error.
      //
      // A forced re-prompt does not fix it either. `prompt=login`
      // re-authenticates the CURRENT user, so entering a different one makes
      // Keycloak throw USER_CONFLICT and report `invalid_user_credentials` —
      // rendered as "Invalid username or password" on a passwordless flow.
      // Only ending the session clears the authenticated user.
      rejectWith('TOKEN_AGGREGATOR_ACCOUNT', 'You are signed in as an aggregator account.');
      renderPage();

      const button = await screen.findByRole('button', { name: /sign out and switch account/i });
      fireEvent.click(button);

      await waitFor(() => expect(endBffSession).toHaveBeenCalled());
      // Regression guard: starting a fresh login here is the broken behaviour —
      // Keycloak's SSO cookie is still live, so it returns the same identity.
      expect(startBffLogin).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalledWith('/auth/login', { replace: true });
    });

    it('shows the LOCALISED body, not the API English, for that case', async () => {
      // The API message is English by construction (it doubles as log and
      // API-client copy). Rendering it verbatim put an English sentence above
      // a translated button on a Hindi or Kannada session.
      rejectWith('TOKEN_AGGREGATOR_ACCOUNT', 'RAW-API-ENGLISH-SHOULD-NOT-RENDER');
      renderPage();
      expect(
        await screen.findByText(/signed in with your aggregator portal account/i),
      ).toBeInTheDocument();
      expect(screen.queryByText(/RAW-API-ENGLISH-SHOULD-NOT-RENDER/)).toBeNull();
    });

    it('offers the sign-out escape for a NON-aggregator rejection too', async () => {
      // The loop is caused by the live realm session, not by which identity it
      // holds. A coordinator whose token carries no `aggregator_id` claim (no
      // mapper on the signals-ui client) lands here, and "Back to sign in"
      // would hand back the same identity for ever.
      rejectWith('TOKEN_ROLE_REJECTED', 'RAW-API-ENGLISH-SHOULD-NOT-RENDER');
      renderPage();

      expect(
        await screen.findByRole('button', { name: /sign out and switch account/i }),
      ).toBeInTheDocument();
      // Localised, not the API's English.
      expect(screen.queryByText(/RAW-API-ENGLISH-SHOULD-NOT-RENDER/)).toBeNull();
      expect(screen.getByText(/already signed in with a different account/i)).toBeInTheDocument();
    });

    it.each([
      'SELF_SIGNUP_DISABLED',
      'IDENTITY_CONFLICT',
      'NO_IDENTIFIER',
      'USER_BANNED',
      'LOGIN_CHANNEL_DISABLED',
    ])('ENDS the session for the account refusal %s (#713)', async (code) => {
      // "Try again" would loop: Keycloak's sign-in is still live, so it hands
      // back the same account. Someone who typed the wrong phone or email
      // must be able to enter a different one.
      rejectWith(code, 'Refused');
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: /sign out and switch account/i }));

      await waitFor(() => expect(endBffSession).toHaveBeenCalled());
      expect(startBffLogin).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalledWith('/auth/login', { replace: true });
    });

    it.each(['IDENTITY_PROVIDER_UNAVAILABLE', 'PROVISIONING_FAILED'])(
      'keeps the plain retry for the outage %s',
      async (code) => {
        // The same account can succeed once the outage passes.
        rejectWith(code, 'Outage');
        renderPage();

        expect(await screen.findByText('Outage')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /sign out and switch account/i })).toBeNull();
      },
    );

    it('keeps the plain retry when signing out could not possibly help', async () => {
      // Switching account cannot fix a misconfigured instance, so offering it
      // would just walk the user round a loop with no exit.
      rejectWith('KEYCLOAK_NOT_CONFIGURED', 'Keycloak is not configured on this instance');
      renderPage();

      expect(await screen.findByText(/not configured/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /sign out and switch account/i })).toBeNull();
    });

    it('falls back to the login page when the server did not end the session', async () => {
      // `false` means nothing is navigating to Keycloak, so the page must move.
      rejectWith('TOKEN_AGGREGATOR_ACCOUNT', 'You are signed in as an aggregator account.');
      endBffSession.mockResolvedValueOnce(false);
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: /sign out and switch account/i }));
      await waitFor(() =>
        expect(navigate).toHaveBeenCalledWith('/auth/login', { replace: true }),
      );
    });

    it('falls back to the login page when the sign-out cannot start', async () => {
      // A dead button would be worse than a redirect that at least moves them.
      rejectWith('TOKEN_AGGREGATOR_ACCOUNT', 'You are signed in as an aggregator account.');
      endBffSession.mockRejectedValueOnce(new Error('keycloak unreachable'));
      renderPage();

      fireEvent.click(await screen.findByRole('button', { name: /sign out and switch account/i }));
      await waitFor(() =>
        expect(navigate).toHaveBeenCalledWith('/auth/login', { replace: true }),
      );
    });
  });
});

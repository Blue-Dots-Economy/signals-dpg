import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { pickBirthYear } from '@/test/pick-dob';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/** Minor-led sign-up on the Keycloak screen (#1111). Mocks follow keycloak-login.test.tsx. */

const CURRENT_YEAR = new Date().getFullYear();

// The login screen is now chosen from the API's auth config, not a build-time
// env var, so the hook is what gets stubbed.
let keycloakEnabled = false;
let configLoading = false;
let signupAllowed = true;
/** Which channels the instance runs — drives the signup form's identifier choice. */
let loginChannels: Array<'phone' | 'email'> = ['phone', 'email'];
/** The instance's MINOR_SESSIONS_ENABLED (`/auth/config`). */
let minorSessions = true;
vi.mock('@/hooks/use-auth-config', () => ({
  useAuthConfig: () => ({
    config: {
      selfSignupAllowed: signupAllowed,
      minor_sessions_enabled: minorSessions,
      loginChannels,
      authProvider: keycloakEnabled ? 'keycloak' : 'betterauth',
      keycloak: keycloakEnabled
        ? { url: 'http://localhost:8080', realm: 'bluedots', clientId: 'signals-ui' }
        : null,
    },
    isLoading: configLoading,
    isKeycloakLogin: keycloakEnabled,
  }),
}));

const toastError = vi.hoisted(() => vi.fn());
vi.mock('sonner', async (orig) => ({
  ...(await orig<typeof import('sonner')>()),
  toast: { error: toastError, success: vi.fn(), message: vi.fn() },
}));

const startKeycloakLogin = vi.fn(async () => {});
const completeKeycloakLogin = vi.fn(async (): Promise<unknown> => ({ id: 'user-1' }));

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    user: null,
    isLoading: false,
    isAuthenticated: false,
    isKeycloakLogin: keycloakEnabled,
    startKeycloakLogin,
    completeKeycloakLogin,
    checkUser: vi.fn(),
    requestOtp: vi.fn(),
    verifyOtp: vi.fn(),
    signOut: vi.fn(),
  }),
}));


// The OTP screen fetches instance auth config and the network on mount; stub
// both so the "toggle off" case doesn't reach for a real API.
vi.mock('@/lib/auth-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/auth-api')>()),
  fetchAuthConfig: vi
    .fn()
    .mockResolvedValue({ selfSignupAllowed: true, loginChannels: ['phone', 'email'] }),
  signupWithKeycloak: (body: SignupBody) => signupWithKeycloak(body),
  startMinorSignup: (body: unknown) => startMinorSignup(body),
  confirmMinorSignupGuardian: (body: unknown) => confirmMinorSignupGuardian(body),
}));
const startMinorSignup = vi.fn<(body: unknown) => Promise<{ shared: boolean; guardianSentTo: string }>>();
const confirmMinorSignupGuardian = vi.fn<(body: unknown) => Promise<void>>();
/** The served network's own schema, feeding the signup domain picker. */
const NETWORK_CONFIG = {
  id: 'blue_dot',
  domains: [
    { id: 'seeker', guardian_consent_required: true },
    { id: 'provider', guardian_consent_required: false },
  ],
};
const fetchNetworkConfig = vi.fn<() => Promise<typeof NETWORK_CONFIG>>();
vi.mock('@/lib/network-api', () => ({
  fetchNetworkConfig: () => fetchNetworkConfig(),
  fetchSchemaEntries: async () => [{ kind: 'network_config', schema: await fetchNetworkConfig() }],
  networkConfigIn: (entries: { schema: unknown }[]) => entries[0].schema,
}));
/** Which domains this deployment serves. null = all (the default here). */
let servedScope: { network: string; domains: string[] } | null = null;
vi.mock('@/lib/served-binding', () => ({ getServedScope: () => servedScope }));

type SignupBody = {
  name: string;
  email?: string;
  phoneNumber?: string;
  domain?: string;
  age?: number;
};
const signupWithKeycloak =
  vi.fn<(body: SignupBody) => Promise<{ ok: true; alreadyRegistered: boolean }>>();

// AuthShell renders the footer, which reads consent config through React Query.
const fetchConsentConfigs = vi.fn<() => Promise<unknown[]>>();
const getConsentStatusByIdentifier =
  vi.fn<() => Promise<{ statuses: { terms: string[]; privacy: string[] } }>>();
type AcceptBody = { source: string; items: Array<{ category: string; version: string }> };
const acceptConsent = vi.fn<(body: AcceptBody) => Promise<{ ok: boolean }>>();
const getConsentStatus =
  vi.fn<() => Promise<{ statuses: { terms: string[]; privacy: string[] } }>>();
vi.mock('@/lib/consent-api', () => ({
  fetchConsentConfigs: () => fetchConsentConfigs(),
  getConsentStatusByIdentifier: () => getConsentStatusByIdentifier(),
  getConsentStatus: () => getConsentStatus(),
  acceptConsent: (body: AcceptBody) => acceptConsent(body),
}));

// Stub the modal so we assert the panel's gating wiring, not the child's
// internals — those have their own tests.
const consentAcceptSpy = vi.fn();
vi.mock('@/components/consent/consent-modal', () => ({
  ConsentModal: (props: { onAccept: () => void }) => {
    consentAcceptSpy.mockImplementation(props.onAccept);
    return (
      <div data-testid="consent-modal">
        <button type="button" onClick={props.onAccept}>
          accept consent
        </button>
      </div>
    );
  },
}));
vi.mock('@/theme/theme-provider', async () => {
  const { resolveTheme } = await import('@/theme/network-themes');
  return {
    useNetworkTheme: () => ({
      themeId: 'blue_dot',
      theme: resolveTheme('blue_dot'),
      brand: 'standard',
    }),
  };
});

// #558: the callback now resolves the first-time-login profile redirect before
// landing. Unmocked, this would make a real request that never settles in jsdom
// and hold the page on the spinner. Default is a completed profile, so the
// landing assertions below are unaffected.
const fetchMyProfilesLite = vi.fn();
vi.mock('@/lib/login-profiles', () => ({
  fetchMyProfilesLite: (networkId: string) => fetchMyProfilesLite(networkId),
}));

const { LoginPage } = await import('../login-page.js');
const { OidcCallbackPage } = await import('../oidc-callback-page.js');

/**
 * The callback page reads `returnTo` / `consentAttempt` off `window.location`,
 * not off the router: they arrive on the redirect the API sends the browser to
 * after it has done the code exchange (AUTH-VULN-03/04). MemoryRouter never
 * touches the real URL, so keep the two in step here.
 */
const wrap = (ui: React.ReactElement, path: string) => {
  window.history.replaceState({}, '', path);
  return (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<div>home</div>} />
        <Route path="/auth/login" element={ui} />
        <Route path="/auth/callback" element={ui} />
        <Route path="/profile/new" element={<div>profile form</div>} />
        <Route path="/auth/who" element={<div>chooser</div>} />
        <Route path="/my-actions" element={<div>my actions</div>} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider>
  );
};

const renderAt = (ui: React.ReactElement, path = '/auth/login') => render(wrap(ui, path));



beforeEach(() => {
  keycloakEnabled = false;
  configLoading = false;
  signupAllowed = true;
  minorSessions = true;
  servedScope = null;
  fetchNetworkConfig.mockReset().mockResolvedValue(NETWORK_CONFIG);
  fetchMyProfilesLite.mockReset().mockResolvedValue([
    { item_id: 'p1', item_domain: 'seeker', lifecycle_status: 'live' },
  ]);
  loginChannels = ['phone', 'email'];
  startKeycloakLogin.mockClear().mockResolvedValue(undefined);
  completeKeycloakLogin.mockClear().mockResolvedValue({ id: 'user-1' });
  signupWithKeycloak.mockClear().mockResolvedValue({ ok: true, alreadyRegistered: false });
  // Default: consent already accepted for the current version, so no gate.
  fetchConsentConfigs.mockReset().mockResolvedValue([]);
  getConsentStatusByIdentifier
    .mockReset()
    .mockResolvedValue({ statuses: { terms: [], privacy: [] } });
  acceptConsent.mockClear().mockResolvedValue({ ok: true });
  // Default: nothing outstanding, so the callback's login-time gate stays shut.
  getConsentStatus.mockReset().mockResolvedValue({ statuses: { terms: [], privacy: [] } });
  localStorage.clear();
});


function problem(status: number, code: string) {
  return Object.assign(new Error(code), { response: { status, data: { error: code, code: code.toLowerCase() } } });
}

const fillSignup = async (birthYear: number) => {
  await userEvent.click(await screen.findByText(/new here/i));
  await userEvent.type(screen.getByLabelText(/your name/i), 'Asha Rao');
  await userEvent.type(screen.getByLabelText(/mobile number/i), '9876543211');
  await userEvent.click(await screen.findByRole('button', { name: /^seeker$/i }));
  await pickBirthYear(birthYear);
  await userEvent.click(screen.getByRole('button', { name: /create account/i }));
};

/** From the name step to a sent guardian code, with a separate guardian phone. */
const reachCodeStep = async () => {
  await fillSignup(CURRENT_YEAR - 15);
  await userEvent.click(await screen.findByRole('button', { name: /continue/i }));
  await userEvent.type(await screen.findByLabelText(/guardian's mobile number/i), '9876543210');
  await userEvent.click(screen.getByRole('button', { name: /send the code/i }));
};

describe('Minor-led sign-up (#1111)', () => {
  beforeEach(() => {
    keycloakEnabled = true;
    startMinorSignup.mockReset().mockResolvedValue({ shared: false, guardianSentTo: '+91******3210' });
    confirmMinorSignupGuardian.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => sessionStorage.removeItem('pendingChildBirthYear'));

  it('age 15 shows the name and guardian steps', async () => {
    renderAt(<LoginPage />);
    await fillSignup(CURRENT_YEAR - 15);

    expect(await screen.findByRole('heading', { name: /sign up with a parent or guardian/i })).toBeTruthy();
    expect((screen.getByLabelText(/your name/i) as HTMLInputElement).value).toBe('Asha Rao');
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByLabelText(/guardian's mobile number/i)).toBeTruthy();
    expect(signupWithKeycloak).not.toHaveBeenCalled();

    await userEvent.type(screen.getByLabelText(/guardian's mobile number/i), '9876543210');
    await userEvent.click(screen.getByRole('button', { name: /send the code/i }));
    await waitFor(() =>
      expect(startMinorSignup).toHaveBeenCalledWith({
        minor: { phoneNumber: '+919876543211' },
        minorName: 'Asha Rao',
        minorBirthYear: CURRENT_YEAR - 15,
        guardian: { phoneNumber: '+919876543210' },
        network: 'blue_dot',
        domain: 'seeker',
      }),
    );
    expect(await screen.findByText(/sent a code to your parent or guardian at \+91\*{6}3210/i)).toBeTruthy();
  });

  it('a shared phone sends one code now and says signing in may send another', async () => {
    startMinorSignup.mockResolvedValue({ shared: true, guardianSentTo: '+91******3211' });
    renderAt(<LoginPage />);
    await fillSignup(CURRENT_YEAR - 15);
    await userEvent.click(await screen.findByRole('button', { name: /continue/i }));
    await userEvent.click(screen.getByRole('checkbox', { name: /uses this same phone number/i }));
    await userEvent.click(screen.getByRole('button', { name: /send the code/i }));

    await waitFor(() => expect(startMinorSignup).toHaveBeenCalled());
    expect(startMinorSignup.mock.calls[0]![0]).toMatchObject({ guardian: { phoneNumber: '+919876543211' } });
    // The year waits for this child's own session (labelled with their name).
    expect(JSON.parse(sessionStorage.getItem('pendingChildBirthYear') ?? 'null')).toMatchObject({ for: expect.any(String) });
    expect(await screen.findByText(/this code confirms your parent or guardian/i)).toBeTruthy();
    expect(screen.getByText(/a second code may be sent/i)).toBeTruthy();
  });

  it('GUARDIAN_MUST_BE_ADULT shows the refusal copy', async () => {
    confirmMinorSignupGuardian.mockRejectedValue(problem(403, 'GUARDIAN_MUST_BE_ADULT'));
    renderAt(<LoginPage />);
    await reachCodeStep();
    await userEvent.type(await screen.findByLabelText(/guardian's code/i), '123456');
    await userEvent.click(screen.getByRole('button', { name: /^confirm$/i }));

    expect(await screen.findByText("This contact can't be used for a parent or guardian.")).toBeTruthy();
    expect(screen.queryByText(/account belongs to/i)).toBeNull();
    expect(startKeycloakLogin).not.toHaveBeenCalled();
  });

  it('WARD_LIMIT_REACHED copy', async () => {
    startMinorSignup.mockRejectedValue(problem(409, 'WARD_LIMIT_REACHED'));
    renderAt(<LoginPage />);
    await reachCodeStep();

    expect(await screen.findByText(/already has the most children one account can hold/i)).toBeTruthy();
  });

  it('confirmation-required shows the tick box and resubmits without a new OTP', async () => {
    confirmMinorSignupGuardian.mockRejectedValueOnce(problem(422, 'GUARDIAN_ADULT_CONFIRMATION_REQUIRED'));
    renderAt(<LoginPage />);
    await reachCodeStep();
    await userEvent.type(await screen.findByLabelText(/guardian's code/i), '123456');
    await userEvent.click(screen.getByRole('button', { name: /^confirm$/i }));

    const tick = await screen.findByRole('checkbox', { name: /confirm i am an adult/i });
    expect(screen.queryByLabelText(/guardian's code/i)).toBeNull();
    await userEvent.click(tick);
    await userEvent.click(screen.getByRole('button', { name: /^confirm$/i }));

    await waitFor(() => expect(confirmMinorSignupGuardian).toHaveBeenCalledTimes(2));
    expect(confirmMinorSignupGuardian.mock.calls[0]![0]).toEqual({ otp: '123456' });
    expect(confirmMinorSignupGuardian.mock.calls[1]![0]).toEqual({ adultConfirmed: true });

    expect(await screen.findByText(/now sign in with your own phone number or email/i)).toBeTruthy();
    expect(screen.queryByText(/\+919876543211/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /sign in to finish/i }));
    await waitFor(() => expect(startKeycloakLogin).toHaveBeenCalled());
  });

  it('known adult guardian never sees the tick box', async () => {
    renderAt(<LoginPage />);
    await reachCodeStep();
    await userEvent.type(await screen.findByLabelText(/guardian's code/i), '123456');
    await userEvent.click(screen.getByRole('button', { name: /^confirm$/i }));

    expect(await screen.findByText(/now sign in with/i)).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /confirm i am an adult/i })).toBeNull();
    expect(confirmMinorSignupGuardian).toHaveBeenCalledTimes(1);
  });

  it('USE_MINOR_SIGNUP from normal sign-up switches to this flow', async () => {
    // An ungated domain asks no year, so only the API can tell; here the
    // panel's own check is bypassed by an adult year the API disagrees with.
    signupWithKeycloak.mockRejectedValue(problem(422, 'USE_MINOR_SIGNUP'));
    renderAt(<LoginPage />);
    await fillSignup(CURRENT_YEAR - 30);

    expect(await screen.findByRole('heading', { name: /sign up with a parent or guardian/i })).toBeTruthy();
    expect(screen.getByLabelText(/your name/i)).toBeTruthy();
  });

  it('MINOR_SESSIONS_DISABLED offers the guardian sign-in', async () => {
    startMinorSignup.mockRejectedValue(problem(403, 'MINOR_SESSIONS_DISABLED'));
    renderAt(<LoginPage />);
    await reachCodeStep();

    expect(await screen.findByText(/is not available here/i)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /sign in as a parent or guardian/i }));
    expect(await screen.findByText(/new here/i)).toBeTruthy();
  });

  it('minor sessions off: an age of 18 or under keeps the parent-or-guardian notice', async () => {
    minorSessions = false;
    renderAt(<LoginPage />);
    await fillSignup(CURRENT_YEAR - 15);

    expect(await screen.findByRole('heading', { name: 'A parent or guardian needs to sign in' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /sign up with a parent or guardian/i })).toBeNull();
    expect(screen.queryByLabelText(/your name/i)).toBeNull();
    expect(signupWithKeycloak).not.toHaveBeenCalled();
    expect(startMinorSignup).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in as a parent or guardian' }));
    expect(await screen.findByText(/new here/i)).toBeTruthy();
  });

  it('minor sessions off: USE_MINOR_SIGNUP keeps the notice too', async () => {
    minorSessions = false;
    signupWithKeycloak.mockRejectedValue(problem(422, 'USE_MINOR_SIGNUP'));
    renderAt(<LoginPage />);
    await fillSignup(CURRENT_YEAR - 30);

    expect(await screen.findByRole('heading', { name: 'A parent or guardian needs to sign in' })).toBeTruthy();
    expect(startMinorSignup).not.toHaveBeenCalled();
  });

  it('minor sessions off: the minor sign-up page says it is not available', async () => {
    minorSessions = false;
    renderAt(<LoginPage />, '/auth/login?signup=minor');

    expect(await screen.findByText(/is not available here/i)).toBeTruthy();
    expect(screen.queryByLabelText(/your name/i)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /sign in as a parent or guardian/i }));
    expect(await screen.findByText(/new here/i)).toBeTruthy();
  });

  it('shows a refusal the login callback sent back', async () => {
    renderAt(<LoginPage />, '/auth/login?auth_error=1&minor_signup_error=MINOR_SIGNUP_PENDING');
    expect(await screen.findByText(/finish it on the device and browser where you started it/i)).toBeTruthy();
  });
});

describe('Login callback with several people on one sign-in (#1111)', () => {
  beforeEach(() => {
    keycloakEnabled = true;
  });

  it('routes to the chooser and comes back to finish', async () => {
    completeKeycloakLogin.mockResolvedValue({ id: 'g', identityChoiceRequired: true });
    renderAt(<OidcCallbackPage />, '/auth/callback?returnTo=%2Fmy-actions');
    expect(await screen.findByText('chooser')).toBeTruthy();
    expect(acceptConsent).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('sharedSignIn')).toBe('1');
  });

  it('a child session lands without the account-level steps', async () => {
    completeKeycloakLogin.mockResolvedValue({
      id: 'g',
      identityChoiceRequired: false,
      sessionScope: { kind: 'child', identity_id: 'c-1', label: 'Asha' },
    });
    renderAt(<OidcCallbackPage />, '/auth/callback?returnTo=%2Fmy-actions');
    expect(await screen.findByText('my actions')).toBeTruthy();
    expect(fetchMyProfilesLite).not.toHaveBeenCalled();
    expect(getConsentStatus).not.toHaveBeenCalled();
  });
});

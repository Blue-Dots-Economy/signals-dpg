import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const verifyOtp = vi.fn();
const signOut = vi.fn();
const endLocalSession = vi.fn();
const setAccountAge = vi.fn();
const needsAccountAge = vi.fn();
const outstandingAccountConsent = vi.fn();
const navigateMock = vi.fn();
const fetchMyProfilesLite = vi.fn();

// Mutable location state the page reads (set per test before render).
let currentState: Record<string, unknown> | null = null;

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({ verifyOtp, signOut, endLocalSession }),
}));
vi.mock('@/theme/theme-provider', async () => {
  const { resolveTheme } = await import('@/theme/network-themes');
  return {
    useNetworkTheme: () => ({ themeId: 'blue_dot', theme: resolveTheme('blue_dot'), brand: 'standard' }),
  };
});
vi.mock('@/lib/account-api', () => ({
  setAccountAge: (...a: unknown[]) => setAccountAge(...a),
}));
vi.mock('@/lib/post-login-gates', () => ({
  needsAccountAge: (...a: unknown[]) => needsAccountAge(...a),
  outstandingAccountConsent: (...a: unknown[]) => outstandingAccountConsent(...a),
}));
vi.mock('@/components/consent/account-consent-gate', () => ({
  AccountConsentGate: (p: { onDone: () => void }) => (
    <button data-testid="consent-gate" onClick={p.onDone}>accept</button>
  ),
}));
vi.mock('@/components/consent/u18/account-age-gate', () => ({
  AccountAgeGate: (p: { accountId: string; onAdult: () => void; onSignOut: () => void }) => (
    <div data-testid="age-gate" data-account={p.accountId}>
      <button onClick={p.onAdult}>adult</button>
      <button onClick={p.onSignOut}>sign out</button>
    </div>
  ),
}));
vi.mock('@/lib/served-binding', () => ({ getServedScope: () => null }));
vi.mock('@/lib/user-api', () => ({ setUserDomains: vi.fn().mockResolvedValue(undefined) }));
// #376: post-login profile check. Default (set in beforeEach) is a live
// profile → lands on home; individual tests override to exercise the redirect.
vi.mock('@/lib/login-profiles', () => ({
  fetchMyProfilesLite: (...a: unknown[]) => fetchMyProfilesLite(...a),
}));
vi.mock('react-router-dom', async (orig) => ({
  ...(await orig<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
  useLocation: () => ({ state: currentState }),
}));
// Stub the OTP input to a single button that submits a code.
vi.mock('@/components/auth/otp-input', () => ({
  OtpInput: (p: { onComplete: (otp: string) => void }) => (
    <button data-testid="otp-submit" onClick={() => p.onComplete('000000')}>submit</button>
  ),
}));

import { OtpPage } from '@/pages/auth/otp-page';

function renderPage() {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <OtpPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  verifyOtp.mockResolvedValue({ id: 'acc-1' });
  setAccountAge.mockResolvedValue({ isMinor: false });
  needsAccountAge.mockResolvedValue(false);
  outstandingAccountConsent.mockResolvedValue(null);
  // Default: user already has a completed (live) profile → no redirect, land home.
  fetchMyProfilesLite.mockResolvedValue([
    { item_id: 'p1', item_domain: 'seeker', lifecycle_status: 'live' },
  ]);
});

describe('OtpPage — someone aged 18 or under (#1095)', () => {
  it('opens the refusal page when sign-in is refused with MINOR_ACCOUNT', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    verifyOtp.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 403, data: { code: 'MINOR_ACCOUNT', error: 'Forbidden' } },
    });

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/auth/minor', { replace: true }));
    expect(endLocalSession).toHaveBeenCalled();
    expect(signOut).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalledWith('/', { replace: true });
  });

  it('opens the refusal page when the stored signup age is a minor, and does not land', async () => {
    currentState = {
      userExists: false,
      phoneNumber: '+911234',
      name: 'New User',
      signupExtras: { domain: 'seeker', age: 15 },
    };
    setAccountAge.mockResolvedValueOnce({ isMinor: true });

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    expect(setAccountAge).toHaveBeenCalledWith('acc-1', 15);
    // The client forgets the session without a sign-out call.
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/auth/minor', { replace: true }));
    expect(endLocalSession).toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalledWith('/', { replace: true });
  });

  it('lands an existing adult on home', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/', { replace: true }));
  });
});

describe('OtpPage — first-time profile redirect (#376)', () => {
  it('sends a user with no completed profile to the create page', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    fetchMyProfilesLite.mockResolvedValue([]); // no profiles

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/profile/new', { replace: true }));
    expect(navigateMock).not.toHaveBeenCalledWith('/', { replace: true });
  });

  it('sends a user with only a draft profile to that draft\'s edit page', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    fetchMyProfilesLite.mockResolvedValue([
      { item_id: 'draft1', item_domain: 'seeker', lifecycle_status: 'draft' },
    ]);

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/profile/draft1/edit', { replace: true }));
  });

  it('a retired-only user stays on the map (retired counts as already set up)', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    // fetchMyProfilesLite includes retired (every lifecycle_status), so a retired
    // profile is seen here and the user is NOT nudged to create a new one.
    fetchMyProfilesLite.mockResolvedValue([
      { item_id: 'r1', item_domain: 'seeker', lifecycle_status: 'retired' },
    ]);

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/', { replace: true }));
    expect(navigateMock).not.toHaveBeenCalledWith('/profile/new', { replace: true });
  });

  it('fails open: if the profile fetch rejects, lands normally (does not get stuck)', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    fetchMyProfilesLite.mockRejectedValue(new Error('network down'));

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    // The redirect check is best-effort — a fetch failure must not block login;
    // the user still lands on the normal destination (home here).
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/', { replace: true }));
    expect(navigateMock).not.toHaveBeenCalledWith('/profile/new', { replace: true });
  });

  it('the first-time redirect takes precedence over a stored redirectTo deep link', async () => {
    currentState = { userExists: true, phoneNumber: '+911234', redirectTo: '/some/deep/link' };
    fetchMyProfilesLite.mockResolvedValue([]); // no profiles → /profile/new

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/profile/new', { replace: true }));
    expect(navigateMock).not.toHaveBeenCalledWith('/some/deep/link', { replace: true });
  });
});

describe('OtpPage — account steps after sign-in (signals-dpg#1061)', () => {
  it('asks for terms/privacy after sign-in and lands once accepted', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    outstandingAccountConsent.mockResolvedValue({ config: {}, variant: 'adult', pendingConsent: { network: 'blue_dot', brand: null, items: [] } });

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    expect(await screen.findByTestId('consent-gate')).toBeInTheDocument();
    expect(outstandingAccountConsent).toHaveBeenCalledWith('blue_dot', 'standard');
    expect(navigateMock).not.toHaveBeenCalledWith('/', { replace: true });

    await userEvent.click(screen.getByTestId('consent-gate'));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/', { replace: true }));
  });

  it('asks the year of birth first, then terms/privacy for an adult', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    needsAccountAge.mockResolvedValue(true);

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    const gate = await screen.findByTestId('age-gate');
    expect(gate).toHaveAttribute('data-account', 'acc-1');
    expect(needsAccountAge).toHaveBeenCalledWith('acc-1', 'blue_dot', null);
    expect(outstandingAccountConsent).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'adult' }));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/', { replace: true }));
    expect(outstandingAccountConsent).toHaveBeenCalled();
  });

  it('signing out from the year-of-birth step returns to the login page', async () => {
    currentState = { userExists: true, phoneNumber: '+911234' };
    needsAccountAge.mockResolvedValue(true);

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));
    await userEvent.click(await screen.findByRole('button', { name: 'sign out' }));

    expect(signOut).toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledWith('/auth/login', { replace: true });
  });

  it('never sends a consent write before the code is verified', async () => {
    currentState = { userExists: true, phoneNumber: '+911234', pendingConsent: { network: 'blue_dot' } };
    verifyOtp.mockRejectedValueOnce(new Error('bad code'));

    renderPage();
    await userEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => expect(verifyOtp).toHaveBeenCalled());
    expect(outstandingAccountConsent).not.toHaveBeenCalled();
  });
});

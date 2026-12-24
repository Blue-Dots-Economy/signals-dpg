import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { pickBirthYear } from '@/test/pick-dob';

const setAccountAge = vi.fn();
vi.mock('@/lib/account-api', () => ({ setAccountAge: (...args: unknown[]) => setAccountAge(...args) }));
const endLocalSession = vi.fn();
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ endLocalSession }) }));
const endBffSession = vi.fn<() => Promise<boolean>>();
vi.mock('@/lib/bff-session', () => ({ endBffSession: () => endBffSession() }));
let minorSessions = true;
vi.mock('@/hooks/use-auth-config', () => ({
  useAuthConfig: () => ({ config: { minor_sessions_enabled: minorSessions } }),
}));
vi.mock('@/components/layout/auth-shell', () => ({
  AuthShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const { AccountAgeGate } = await import('../account-age-gate');
const { MinorAccountPage } = await import('@/pages/auth/minor-account-page');
const { takeMinorSignupRequest } = await import('@/lib/minor-account');

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}

beforeEach(() => {
  setAccountAge.mockReset();
  endLocalSession.mockReset();
  endBffSession.mockReset().mockResolvedValue(true);
  sessionStorage.clear();
  minorSessions = true;
});

describe('Retiring the "guardian signs in" gate (#1111)', () => {
  it('minor answer routes to minor sign-up', async () => {
    setAccountAge.mockResolvedValue({ isMinor: true });
    render(
      <MemoryRouter initialEntries={['/']}>
        <AccountAgeGate accountId="acc-1" inline onAdult={() => {}} onSignOut={() => {}} />
        <Where />
      </MemoryRouter>,
    );
    await pickBirthYear(new Date().getFullYear() - 15);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    await userEvent.click(screen.getByRole('button', { name: "Yes, it's my own year" }));

    // Sign-out first: the person's own sign-in would otherwise carry on at
    // Keycloak, whose end-session page then brings them to minor sign-up.
    await waitFor(() => expect(endBffSession).toHaveBeenCalled());
    expect(endLocalSession).toHaveBeenCalled();
    expect(takeMinorSignupRequest()).toBe(true);
    expect(screen.getByTestId('where')).not.toHaveTextContent('/auth/minor');
  });

  it('a sign-out that did not finish lands on the notice, which offers a retry', async () => {
    endBffSession.mockResolvedValue(false);
    setAccountAge.mockResolvedValue({ isMinor: true });
    render(
      <MemoryRouter initialEntries={['/']}>
        <AccountAgeGate accountId="acc-1" inline onAdult={() => {}} onSignOut={() => {}} />
        <Where />
      </MemoryRouter>,
    );
    await pickBirthYear(new Date().getFullYear() - 15);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    await userEvent.click(screen.getByRole('button', { name: "Yes, it's my own year" }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/auth\/minor$/));
  });

  it('MINOR_ACCOUNT from the API still shows the notice', async () => {
    render(
      <MemoryRouter initialEntries={['/auth/minor']}>
        <Routes>
          <Route path="/auth/minor" element={<MinorAccountPage />} />
          <Route path="/auth/login" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId('minor-account-notice')).toBeInTheDocument();
    expect(screen.getByText(/sign up again as yourself/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /sign up with a parent or guardian/i }));
    await waitFor(() => expect(endBffSession).toHaveBeenCalled());
    expect(takeMinorSignupRequest()).toBe(true);
  });

  it('minor sessions off: a minor answer keeps the guardian sign-in notice, with no sign-up entry', async () => {
    minorSessions = false;
    setAccountAge.mockResolvedValue({ isMinor: true });
    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<AccountAgeGate accountId="acc-1" inline onAdult={() => {}} onSignOut={() => {}} />} />
          <Route path="/auth/minor" element={<MinorAccountPage />} />
          <Route path="/auth/login" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText(/needs a parent or guardian to sign in for them/i)).toBeInTheDocument();
    await pickBirthYear(new Date().getFullYear() - 15);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    await userEvent.click(screen.getByRole('button', { name: "Yes, it's my own year" }));

    expect(await screen.findByRole('heading', { name: 'A parent or guardian needs to sign in' })).toBeInTheDocument();
    expect(endLocalSession).toHaveBeenCalled();
    expect(endBffSession).not.toHaveBeenCalled();
    expect(takeMinorSignupRequest()).toBe(false);

    await userEvent.click(screen.getByRole('button', { name: 'Sign in as a parent or guardian' }));
    await waitFor(() => expect(endBffSession).toHaveBeenCalled());
    expect(takeMinorSignupRequest()).toBe(false);
  });
});

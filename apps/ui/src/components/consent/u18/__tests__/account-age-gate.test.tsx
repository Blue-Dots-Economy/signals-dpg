import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { pickBirthYear } from '@/test/pick-dob';

const submitU18Dob = vi.fn();
vi.mock('@/lib/consent-api', () => ({ submitU18Dob: (body: unknown) => submitU18Dob(body) }));
const endLocalSession = vi.fn();
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ endLocalSession }) }));
const endBffSession = vi.fn<() => Promise<boolean>>();
vi.mock('@/lib/bff-session', () => ({ endBffSession: () => endBffSession() }));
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
  submitU18Dob.mockReset();
  endLocalSession.mockReset();
  endBffSession.mockReset().mockResolvedValue(false);
  sessionStorage.clear();
});

describe('Retiring the "guardian signs in" gate (#1111)', () => {
  it('minor answer routes to minor sign-up', async () => {
    submitU18Dob.mockResolvedValue({ isMinor: true });
    render(
      <MemoryRouter initialEntries={['/']}>
        <AccountAgeGate network="blue_dot" inline onAdult={() => {}} onSignOut={() => {}} />
        <Where />
      </MemoryRouter>,
    );
    await pickBirthYear(new Date().getFullYear() - 15);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    await userEvent.click(screen.getByRole('button', { name: "Yes, it's my own year" }));

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/auth/login?signup=minor'));
    expect(endLocalSession).toHaveBeenCalled();
    // Sign-out first: the person's own sign-in would otherwise carry on at Keycloak.
    expect(endBffSession).toHaveBeenCalled();
    expect(takeMinorSignupRequest()).toBe(true);
    expect(screen.getByTestId('where')).not.toHaveTextContent('/auth/minor');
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
    expect(await screen.findByTestId('where')).toHaveTextContent('/auth/login?signup=minor');
  });
});

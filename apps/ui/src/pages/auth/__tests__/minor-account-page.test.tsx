import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const endBffSession = vi.fn<() => Promise<boolean>>();
vi.mock('@/lib/bff-session', () => ({ endBffSession: () => endBffSession() }));
vi.mock('@/hooks/use-auth-config', () => ({
  useAuthConfig: () => ({ config: { minor_sessions_enabled: true } }),
}));
vi.mock('@/components/layout/auth-shell', () => ({
  AuthShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { MinorAccountPage } from '../minor-account-page';

function renderPage() {
  render(
    <MemoryRouter initialEntries={['/auth/minor']}>
      <Routes>
        <Route path="/auth/minor" element={<MinorAccountPage />} />
        <Route path="/auth/login" element={<p>login page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('MinorAccountPage (#1095)', () => {
  beforeEach(() => {
    endBffSession.mockReset();
  });

  it('explains that they sign up with a parent or guardian', () => {
    renderPage();
    expect(
      screen.getByRole('heading', { name: 'Sign up with a parent or guardian' }),
    ).toBeInTheDocument();
  });

  it('ends any sign-in left over; Keycloak then takes the browser to sign-in', async () => {
    endBffSession.mockResolvedValue(true);
    renderPage();

    await userEvent.click(screen.getByRole('button', { name: 'Sign up with a parent or guardian' }));

    await waitFor(() => expect(endBffSession).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("a sign-out that did not finish stays here with a retry, never on the login page", async () => {
    endBffSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    renderPage();
    const button = screen.getByRole('button', { name: 'Sign up with a parent or guardian' });

    await userEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent("Sign-out didn't finish. Try again.");
    expect(screen.queryByText('login page')).toBeNull();

    await userEvent.click(button);
    await waitFor(() => expect(endBffSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});

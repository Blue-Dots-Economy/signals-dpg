import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const endBffSession = vi.fn<() => Promise<boolean>>();
vi.mock('@/lib/bff-session', () => ({ endBffSession: () => endBffSession() }));
vi.mock('@/components/layout/auth-shell', () => ({
  AuthShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { MinorSessionsOffPage } from '../minor-sessions-off-page';
import { MINOR_SESSIONS_OFF_PATH, showMinorSessionsOff } from '@/lib/minor-account';

function renderPage() {
  render(
    <MemoryRouter initialEntries={[MINOR_SESSIONS_OFF_PATH]}>
      <Routes>
        <Route path={MINOR_SESSIONS_OFF_PATH} element={<MinorSessionsOffPage />} />
        <Route path="/auth/login" element={<p>login page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Minor sessions turned off on a signed-in child session (#1111)', () => {
  beforeEach(() => endBffSession.mockReset());

  it('shows a neutral notice with one way on: sign in as a parent or guardian', () => {
    renderPage();
    expect(screen.getByText(/18 or under is not available here/i)).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Sign in as a parent or guardian' })).toBeInTheDocument();
  });

  it('the button ends the session here and at Keycloak (which then navigates)', async () => {
    endBffSession.mockResolvedValue(true);
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in as a parent or guardian' }));
    await waitFor(() => expect(endBffSession).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('login page')).toBeNull();
  });

  it('a sign-out that did not finish stays on the notice with a retry', async () => {
    endBffSession.mockResolvedValue(false);
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in as a parent or guardian' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Sign-out didn't finish. Try again.");
    expect(screen.queryByText('login page')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in as a parent or guardian' })).toBeEnabled();
  });
});

describe('showMinorSessionsOff — no loop', () => {
  const original = window.location;
  let href = '';
  const at = (pathname: string) => {
    href = '';
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        pathname,
        search: '',
        get href() {
          return href;
        },
        set href(next: string) {
          href = next;
        },
      },
    });
  };
  afterEach(() => Object.defineProperty(window, 'location', { configurable: true, value: original }));

  it('sends any page to the notice, never to the chooser or the login page', () => {
    at('/my-actions');
    showMinorSessionsOff();
    expect(href).toBe(MINOR_SESSIONS_OFF_PATH);
  });

  it('on the notice itself (its own /auth/me also fails) it stays put', () => {
    at(MINOR_SESSIONS_OFF_PATH);
    showMinorSessionsOff();
    expect(href).toBe('');
  });
});

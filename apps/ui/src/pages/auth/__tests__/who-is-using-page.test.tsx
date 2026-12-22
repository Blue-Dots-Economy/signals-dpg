import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/components/layout/auth-shell', () => ({
  AuthShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const listSignInIdentities = vi.fn();
const selectSignInIdentity = vi.fn();
vi.mock('@/lib/auth-api', () => ({
  listSignInIdentities: () => listSignInIdentities(),
  selectSignInIdentity: (id: string) => selectSignInIdentity(id),
}));

const reloadUser = vi.fn();
const signOut = vi.fn();
const auth = { isAuthenticated: true, isLoading: false, reloadUser, signOut };
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }));

const { WhoIsUsingPage } = await import('../who-is-using-page');

const IDENTITIES = [
  { identity_id: 'g-1', kind: 'guardian', label: 'Ravi Rao' },
  { identity_id: 'c-1', kind: 'child', label: 'Asha' },
  { identity_id: 'c-2', kind: 'child', label: 'Kiran' },
];

function renderAt(path = '/auth/who?redirect=%2Fmy-actions') {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/auth/who" element={<WhoIsUsingPage />} />
          <Route path="/my-actions" element={<p>my actions</p>} />
          <Route path="/" element={<p>home</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  listSignInIdentities.mockReset().mockResolvedValue(IDENTITIES);
  selectSignInIdentity.mockReset().mockResolvedValue(undefined);
  reloadUser.mockReset().mockResolvedValue({ id: 'u' });
  signOut.mockReset();
  sessionStorage.clear();
});

describe('WhoIsUsingPage (#1111)', () => {
  it('lists guardian and siblings by name and binds the choice', async () => {
    renderAt();
    expect(await screen.findByRole('button', { name: /ravi rao/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /kiran/i })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /asha/i }));

    await waitFor(() => expect(selectSignInIdentity).toHaveBeenCalledWith('c-1'));
    expect(reloadUser).toHaveBeenCalled();
    expect(await screen.findByText('my actions')).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
  });

  it('select failure stays on the chooser', async () => {
    selectSignInIdentity.mockRejectedValue(
      Object.assign(new Error('x'), { response: { status: 404, data: { error: 'IDENTITY_NOT_FOUND' } } }),
    );
    renderAt();
    await userEvent.click(await screen.findByRole('button', { name: /kiran/i }));

    expect(await screen.findByText(/no longer on this sign-in/i)).toBeTruthy();
    expect(screen.getByRole('heading', { name: /who is using the app/i })).toBeTruthy();
    expect(reloadUser).not.toHaveBeenCalled();
  });

  it('never leaves the app for an outside return address', async () => {
    renderAt('/auth/who?redirect=%2F%2Fevil.example');
    await userEvent.click(await screen.findByRole('button', { name: /ravi rao/i }));
    expect(await screen.findByText('home')).toBeTruthy();
  });

  it('explains when sign-in for children is turned off', async () => {
    listSignInIdentities.mockResolvedValue([IDENTITIES[0]]);
    renderAt('/auth/who?reason=minor_sessions_disabled');
    expect(await screen.findByText(/18 or under is not available here/i)).toBeTruthy();
  });
});

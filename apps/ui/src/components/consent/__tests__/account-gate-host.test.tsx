import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, d?: string) => d ?? k }) }));

const auth = vi.hoisted(() => ({
  user: null as null | { id: string; sessionScope?: unknown },
  signOut: vi.fn(),
}));
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => auth }));
vi.mock('@/theme/theme-provider', () => ({ useNetworkTheme: () => ({ themeId: 'blue_dot', brand: 'acme' }) }));

const loadAccountGate = vi.fn();
vi.mock('@/lib/post-login-gates', () => ({ loadAccountGate: (...a: unknown[]) => loadAccountGate(...a) }));

vi.mock('@/components/consent/u18/account-age-gate', () => ({
  AccountAgeGate: (p: { accountId: string; onAdult: () => void; onSignOut: () => void }) => (
    <div data-testid="age-gate" data-account={p.accountId}>
      <button type="button" onClick={p.onAdult}>
        adult
      </button>
    </div>
  ),
}));
vi.mock('@/components/consent/account-consent-gate', () => ({
  AccountConsentGate: (p: { onDone: () => void; onSignOut: () => void }) => (
    <div data-testid="consent-gate">
      <button type="button" onClick={p.onDone}>
        accepted
      </button>
      <button type="button" onClick={p.onSignOut}>
        gate sign out
      </button>
    </div>
  ),
}));

const { AccountGateHost, useAccountGatePending } = await import('../account-gate-host');

function PendingProbe() {
  return <output data-testid="pending">{String(useAccountGatePending())}</output>;
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AccountGateHost />
        <PendingProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const OUTSTANDING = { kind: 'consent', outstanding: { variant: 'adult' } };

beforeEach(() => {
  vi.clearAllMocks();
  auth.user = { id: 'acc-1', sessionScope: null };
});

describe('AccountGateHost (signals-dpg#1061)', () => {
  it('gates any signed-in page, so a reload or a direct link is asked too', async () => {
    loadAccountGate.mockResolvedValue(OUTSTANDING);
    renderAt('/my-actions');
    expect(await screen.findByTestId('consent-gate')).toBeInTheDocument();
    expect(loadAccountGate).toHaveBeenCalledWith('acc-1', 'blue_dot', 'acme');
    expect(screen.getByTestId('pending')).toHaveTextContent('true');
  });

  it('covers the page with a labelled loading state until the gate decides', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    loadAccountGate.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderAt('/');

    const loading = await screen.findByRole('status', { name: 'Checking your account' });
    expect(loading).toHaveClass('fixed', 'inset-0');
    expect(screen.getByTestId('pending')).toHaveTextContent('true');

    resolve({ kind: 'clear' });
    await waitFor(() => expect(screen.queryByTestId('account-gate-loading')).toBeNull());
    expect(screen.getByTestId('pending')).toHaveTextContent('false');
  });

  it('asks the year of birth first, then re-reads and asks for the terms', async () => {
    loadAccountGate.mockResolvedValueOnce({ kind: 'age' }).mockResolvedValueOnce(OUTSTANDING);
    renderAt('/');
    expect(await screen.findByTestId('age-gate')).toHaveAttribute('data-account', 'acc-1');
    await userEvent.click(screen.getByRole('button', { name: 'adult' }));
    expect(await screen.findByTestId('consent-gate')).toBeInTheDocument();
  });

  it('closes once the terms are recorded and lets pages show their own prompts', async () => {
    loadAccountGate.mockResolvedValueOnce(OUTSTANDING).mockResolvedValue({ kind: 'clear' });
    renderAt('/');
    await userEvent.click(await screen.findByRole('button', { name: 'accepted' }));
    await waitFor(() => expect(screen.queryByTestId('consent-gate')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('pending')).toHaveTextContent('false'));
  });

  it('fails closed: a failed read blocks with Retry and Sign out', async () => {
    loadAccountGate.mockRejectedValueOnce(new Error('down')).mockResolvedValue(OUTSTANDING);
    renderAt('/');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByTestId('pending')).toHaveTextContent('true');

    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('consent-gate')).toBeInTheDocument();
  });

  it('sign out from the error ends the session', async () => {
    loadAccountGate.mockRejectedValue(new Error('down'));
    renderAt('/');
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(auth.signOut).toHaveBeenCalled();
  });

  it('sign out from the documents ends the session', async () => {
    loadAccountGate.mockResolvedValue(OUTSTANDING);
    renderAt('/');
    await userEvent.click(await screen.findByRole('button', { name: 'gate sign out' }));
    expect(auth.signOut).toHaveBeenCalled();
  });

  it("is skipped in a child's own session: the terms are the guardian's", () => {
    auth.user = { id: 'acc-1', sessionScope: { kind: 'child', identity_id: 'i1', label: 'Asha' } };
    renderAt('/');
    expect(loadAccountGate).not.toHaveBeenCalled();
    expect(screen.getByTestId('pending')).toHaveTextContent('false');
  });

  it('is skipped on the sign-in pages and the legal pages, and when signed out', () => {
    renderAt('/auth/callback');
    renderAt('/legal');
    auth.user = null;
    renderAt('/');
    expect(loadAccountGate).not.toHaveBeenCalled();
  });
});

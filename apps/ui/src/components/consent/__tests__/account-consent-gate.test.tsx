import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { OutstandingConsent } from '@/lib/consent-gate';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, d?: string) => d ?? k }) }));
const toastInfo = vi.fn();
vi.mock('sonner', () => ({ toast: { info: (...a: unknown[]) => toastInfo(...a), error: vi.fn() } }));

const recordGateConsent = vi.fn();
const loadOutstandingConsent = vi.fn();
vi.mock('@/lib/consent-gate', async (orig) => {
  const actual = await orig<typeof import('@/lib/consent-gate')>();
  return {
    reloadMatchesStale: actual.reloadMatchesStale,
    recordGateConsent: (...a: unknown[]) => recordGateConsent(...a),
    loadOutstandingConsent: (...a: unknown[]) => loadOutstandingConsent(...a),
  };
});
vi.mock('@/components/consent/consent-modal', () => ({
  ConsentModal: (p: { onAccept: () => void; onSignOut: () => void; busy?: boolean; config: { tag: string } }) => (
    <div>
      <button type="button" data-testid="modal" data-tag={p.config.tag} data-busy={String(!!p.busy)} onClick={p.onAccept}>
        accept
      </button>
      <button type="button" onClick={p.onSignOut}>
        modal sign out
      </button>
    </div>
  ),
}));

const { AccountConsentGate } = await import('../account-consent-gate');

function outstanding(tag: string, version: number): OutstandingConsent {
  return {
    config: { tag } as unknown as OutstandingConsent['config'],
    variant: 'adult',
    pendingConsent: { network: 'blue_dot', brand: null, items: [{ category: 'terms', version }] },
  };
}

function renderGate(start = outstanding('v2', 2)) {
  const onDone = vi.fn();
  const onSignOut = vi.fn();
  render(<AccountConsentGate outstanding={start} onDone={onDone} onSignOut={onSignOut} />);
  return { onDone, onSignOut };
}

describe('AccountConsentGate', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records the documents and finishes', async () => {
    recordGateConsent.mockResolvedValue({ kind: 'recorded' });
    const { onDone } = renderGate();
    await userEvent.click(screen.getByTestId('modal'));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(recordGateConsent).toHaveBeenCalledWith(outstanding('v2', 2).pendingConsent);
  });

  it('a fast double press writes once', async () => {
    let release: (v: unknown) => void = () => undefined;
    recordGateConsent.mockReturnValue(new Promise((r) => { release = r; }));
    const { onDone } = renderGate();
    const accept = screen.getByTestId('modal');
    accept.click();
    accept.click();
    release({ kind: 'recorded' });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(recordGateConsent).toHaveBeenCalledTimes(1);
  });

  it('on a stale version, shows the documents at the version the server named and asks again', async () => {
    recordGateConsent
      .mockResolvedValueOnce({ kind: 'stale', category: 'terms', currentVersion: 3 })
      .mockResolvedValueOnce({ kind: 'recorded' });
    loadOutstandingConsent.mockResolvedValue(outstanding('v3', 3));
    const { onDone } = renderGate();

    await userEvent.click(screen.getByTestId('modal'));
    await waitFor(() => expect(screen.getByTestId('modal')).toHaveAttribute('data-tag', 'v3'));
    expect(loadOutstandingConsent).toHaveBeenCalledWith('blue_dot', null);
    expect(toastInfo).toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('modal'));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(recordGateConsent).toHaveBeenLastCalledWith(outstanding('v3', 3).pendingConsent);
  });

  it('never loops: reloaded documents that still miss the named version show the blocking error', async () => {
    recordGateConsent.mockResolvedValue({ kind: 'stale', category: 'terms', currentVersion: 3 });
    // The documents this app reads are still at v2.
    loadOutstandingConsent.mockResolvedValue(outstanding('v2', 2));
    const { onDone, onSignOut } = renderGate();

    await userEvent.click(screen.getByTestId('modal'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not save your agreement/i);
    expect(screen.queryByTestId('modal')).toBeNull();
    expect(recordGateConsent).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(onSignOut).toHaveBeenCalled();
  });

  it('retry re-reads the documents and shows them once they match', async () => {
    recordGateConsent.mockResolvedValue({ kind: 'stale', category: 'terms', currentVersion: 3 });
    loadOutstandingConsent.mockResolvedValueOnce(outstanding('v2', 2)).mockResolvedValueOnce(outstanding('v3', 3));
    renderGate();

    await userEvent.click(screen.getByTestId('modal'));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByTestId('modal')).toHaveAttribute('data-tag', 'v3'));
  });

  it('finishes when nothing is owed any more after a stale answer', async () => {
    recordGateConsent.mockResolvedValue({ kind: 'stale', category: 'terms', currentVersion: 3 });
    loadOutstandingConsent.mockResolvedValue(null);
    const { onDone } = renderGate();
    await userEvent.click(screen.getByTestId('modal'));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('fails closed: a failed write blocks with Retry and Sign out, and never lets the person in', async () => {
    recordGateConsent.mockRejectedValue(new Error('down'));
    loadOutstandingConsent.mockResolvedValue(outstanding('v2', 2));
    const { onDone } = renderGate();

    await userEvent.click(screen.getByTestId('modal'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();

    // Retry reads again and shows the documents to accept.
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByTestId('modal')).toBeInTheDocument());
    expect(onDone).not.toHaveBeenCalled();
  });

  it('a failed retry stays on the blocking error', async () => {
    recordGateConsent.mockRejectedValue(new Error('down'));
    loadOutstandingConsent.mockRejectedValue(new Error('still down'));
    renderGate();
    await userEvent.click(screen.getByTestId('modal'));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(loadOutstandingConsent).toHaveBeenCalled());
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('offers sign out from the documents themselves', async () => {
    const { onSignOut } = renderGate();
    await userEvent.click(screen.getByRole('button', { name: 'modal sign out' }));
    expect(onSignOut).toHaveBeenCalled();
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { OutstandingConsent } from '@/lib/consent-gate';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, d?: string) => d ?? k }) }));
const toastInfo = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({ toast: { info: (...a: unknown[]) => toastInfo(...a), error: (...a: unknown[]) => toastError(...a) } }));

const recordGateConsent = vi.fn();
const loadOutstandingConsent = vi.fn();
vi.mock('@/lib/consent-gate', () => ({
  recordGateConsent: (...a: unknown[]) => recordGateConsent(...a),
  loadOutstandingConsent: (...a: unknown[]) => loadOutstandingConsent(...a),
}));
vi.mock('@/components/consent/consent-modal', () => ({
  ConsentModal: (p: { onAccept: () => void; variant: string; config: { tag: string } }) => (
    <button type="button" data-testid="modal" data-tag={p.config.tag} data-variant={p.variant} onClick={p.onAccept}>
      accept
    </button>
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

describe('AccountConsentGate', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records the documents and finishes', async () => {
    recordGateConsent.mockResolvedValue('recorded');
    const onDone = vi.fn();
    render(<AccountConsentGate outstanding={outstanding('v2', 2)} onDone={onDone} />);

    await userEvent.click(screen.getByTestId('modal'));

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(recordGateConsent).toHaveBeenCalledWith(outstanding('v2', 2).pendingConsent);
  });

  it('on a stale version, shows the current documents and asks again', async () => {
    recordGateConsent.mockResolvedValueOnce('stale').mockResolvedValueOnce('recorded');
    loadOutstandingConsent.mockResolvedValue(outstanding('v3', 3));
    const onDone = vi.fn();
    render(<AccountConsentGate outstanding={outstanding('v2', 2)} onDone={onDone} />);

    await userEvent.click(screen.getByTestId('modal'));

    await waitFor(() => expect(screen.getByTestId('modal')).toHaveAttribute('data-tag', 'v3'));
    expect(loadOutstandingConsent).toHaveBeenCalledWith('blue_dot', null);
    expect(toastInfo).toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('modal'));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(recordGateConsent).toHaveBeenLastCalledWith(outstanding('v3', 3).pendingConsent);
  });

  it('finishes when nothing is owed any more after a stale answer', async () => {
    recordGateConsent.mockResolvedValue('stale');
    loadOutstandingConsent.mockResolvedValue(null);
    const onDone = vi.fn();
    render(<AccountConsentGate outstanding={outstanding('v2', 2)} onDone={onDone} />);

    await userEvent.click(screen.getByTestId('modal'));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('a failed write warns and lets the person in (asked again next sign-in)', async () => {
    recordGateConsent.mockRejectedValue(new Error('down'));
    const onDone = vi.fn();
    render(<AccountConsentGate outstanding={outstanding('v2', 2)} onDone={onDone} />);

    await userEvent.click(screen.getByTestId('modal'));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(toastError).toHaveBeenCalledWith('auth.toast_consent_persist_error');
  });
});

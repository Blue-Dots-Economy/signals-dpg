import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GuardianCodeHost } from '../guardian-code-host';
import { askGuardianCode } from '@/lib/guardian-code-prompt';
import { emitSessionScopeRefused } from '@/lib/auth-events';

const toastInfo = vi.fn();
vi.mock('sonner', () => ({ toast: { info: (...a: unknown[]) => toastInfo(...a) } }));

vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));

async function typeCode(code: string) {
  const user = userEvent.setup();
  const first = (await screen.findAllByRole('textbox'))[0]!;
  await user.click(first);
  await user.keyboard(code);
}

describe('GuardianCodeHost (#1111)', () => {
  it('collects the code, sends it and closes', async () => {
    render(<GuardianCodeHost />);
    const send = vi.fn().mockResolvedValue(undefined);
    let asked: Promise<void> | null = null;
    act(() => {
      asked = askGuardianCode({ sentTo: '+91******3210', reveal: false, send });
    });

    expect(await screen.findByText(/your parent or guardian needs to approve this/i)).toBeTruthy();
    expect(screen.getByText(/saving your change/i)).toBeTruthy();
    await typeCode('123456');

    await waitFor(() => expect(send).toHaveBeenCalledWith('123456'));
    await expect(asked).resolves.toBeUndefined();
    await waitFor(() => expect(screen.queryByText(/needs to approve this/i)).toBeNull());
  });

  it('a refused code shows its message and stays open', async () => {
    render(<GuardianCodeHost />);
    const send = vi
      .fn()
      .mockRejectedValue({ isAxiosError: true, response: { status: 403, data: { error: 'GUARDIAN_OTP_INVALID' } } });
    act(() => {
      void askGuardianCode({ reveal: true, send })?.catch(() => undefined);
    });
    expect(await screen.findByText(/showing your private details/i)).toBeTruthy();
    await typeCode('000000');

    expect(await screen.findByText(/incorrect code/i)).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/needs to approve this/i)).toBeTruthy();
  });
});

describe('GuardianCodeHost — a guardian signing off a child profile (signals-dpg#1061)', () => {
  it('shows the guardian copy, not the "ask your parent" copy, and sends the code', async () => {
    render(<GuardianCodeHost />);
    const send = vi.fn().mockResolvedValue(undefined);
    let asked: Promise<void> | null = null;
    act(() => {
      asked = askGuardianCode({ sentTo: 'g***@example.org', reveal: false, signOff: true, send });
    });

    expect(await screen.findByText(/enter the code to confirm for your child/i)).toBeTruthy();
    expect(screen.getByText(/we sent a code to g\*\*\*@example\.org/i)).toBeTruthy();
    expect(screen.queryByText(/your parent or guardian needs to approve this/i)).toBeNull();
    await typeCode('654321');

    await waitFor(() => expect(send).toHaveBeenCalledWith('654321'));
    await expect(asked).resolves.toBeUndefined();
  });
});

describe('GuardianCodeHost — giving up rejects the caller (#1111)', () => {
  const ask = () => askGuardianCode({ reveal: false, send: vi.fn() });

  it('closing the dialog rejects the caller and sends nothing', async () => {
    render(<GuardianCodeHost />);
    let asked: Promise<void> | null = null;
    act(() => {
      asked = ask();
    });
    await screen.findByText(/needs to approve this/i);
    await userEvent.click(screen.getByRole('button', { name: /close/i }));
    await expect(asked).rejects.toThrow();
    await waitFor(() => expect(screen.queryByText(/needs to approve this/i)).toBeNull());
  });

  it('Escape rejects the caller', async () => {
    render(<GuardianCodeHost />);
    let asked: Promise<void> | null = null;
    act(() => {
      asked = ask();
    });
    await screen.findByText(/needs to approve this/i);
    await userEvent.keyboard('{Escape}');
    await expect(asked).rejects.toThrow();
  });

  it('unmounting with the dialog open rejects the caller instead of leaving it waiting', async () => {
    const { unmount } = render(<GuardianCodeHost />);
    let asked: Promise<void> | null = null;
    act(() => {
      asked = ask();
    });
    await screen.findByText(/needs to approve this/i);
    unmount();
    await expect(asked).rejects.toThrow();
  });
});

describe('A route closed to a child session (#1111)', () => {
  it('shows one neutral ask-your-parent-or-guardian notice, never the raw refusal', () => {
    const { unmount } = render(<GuardianCodeHost />);
    act(() => {
      emitSessionScopeRefused();
      emitSessionScopeRefused();
    });
    expect(toastInfo).toHaveBeenCalledTimes(2);
    const [message, opts] = toastInfo.mock.calls[0] as [string, { id: string }];
    expect(message).toMatch(/ask your parent or guardian/i);
    expect(message).not.toMatch(/SESSION_SCOPE|403/);
    // One id, so repeats replace the notice instead of stacking.
    expect(opts.id).toBe((toastInfo.mock.calls[1] as [string, { id: string }])[1].id);
    unmount();
    emitSessionScopeRefused();
    expect(toastInfo).toHaveBeenCalledTimes(2);
  });
});

describe('GuardianCodeHost over another blocking dialog', () => {
  it('moves focus to the code input, not the dialog underneath', async () => {
    const { ConsentModal } = await import('@/components/consent/consent-modal');
    const config = {
      documents: {
        terms: { current_version: 1, versions: [{ version: 1, title: 'T', content: 't', effective_from: '2024-01-01' }] },
        privacy: { current_version: 1, versions: [{ version: 1, title: 'P', content: 'p', effective_from: '2024-01-01' }] },
        profile_creation: { current_version: 1, versions: [{ version: 1, statement: 's', effective_from: '2024-01-01' }] },
      },
    };
    render(
      <>
        <ConsentModal open mode="gate" initialTab="privacy" config={config} onAccept={() => undefined} />
        <GuardianCodeHost />
      </>,
    );
    act(() => {
      void askGuardianCode({ reveal: false, signOff: true, send: vi.fn() })?.catch(() => undefined);
    });
    await screen.findByText(/enter the code to confirm for your child/i);
    await waitFor(() => expect(document.activeElement?.tagName).toBe('INPUT'));
    const codeDialog = screen.getByText(/enter the code to confirm for your child/i).closest('[role="dialog"]');
    expect(codeDialog?.contains(document.activeElement)).toBe(true);
  });
});

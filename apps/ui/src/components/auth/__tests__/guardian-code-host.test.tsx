import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { GuardianCodeHost } from '../guardian-code-host';
import { askGuardianCode } from '@/lib/guardian-code-prompt';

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

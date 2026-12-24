import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pickBirthYear } from '@/test/pick-dob';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';

const setAccountAge = vi.fn();
vi.mock('@/lib/account-api', () => ({
  setAccountAge: (...args: unknown[]) => setAccountAge(...args),
}));

const CURRENT_YEAR = new Date().getFullYear();

async function renderDobStep(onResolved: (isMinor: boolean) => void) {
  const { DobStep } = await import('../dob-step');
  render(
    <>
      <Toaster />
      <DobStep accountId="acc-1" onResolved={onResolved} />
    </>,
  );
}

describe('DobStep (birth year → age, #331)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Continue without a year says it is required under the select and sends nothing (no month asked)', async () => {
    await renderDobStep(vi.fn());
    const submit = screen.getByRole('button', { name: /continue/i });
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    expect(screen.getByText('Your own year of birth is required.')).toBeInTheDocument();
    expect(setAccountAge).not.toHaveBeenCalled();
    await pickBirthYear(2012);
    expect(screen.queryByRole('combobox', { name: /birth month/i })).toBeNull();
    expect(screen.queryByText('Your own year of birth is required.')).toBeNull();
  });

  it('shows a rejected year under the select', async () => {
    setAccountAge.mockRejectedValue({ isAxiosError: true, response: { status: 400, data: { error: 'INVALID_AGE' } } });
    await renderDobStep(vi.fn());
    await pickBirthYear(1990);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(await screen.findByText('That birth year looks invalid.')).toBeInTheDocument();
  });

  it('submits the derived age (currentYear - birthYear)', async () => {
    setAccountAge.mockResolvedValue({ isMinor: true });
    const onResolved = vi.fn();
    await renderDobStep(onResolved);

    await pickBirthYear(2012);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));
    // A minor's year is confirmed first: once stored it locks the account.
    expect(setAccountAge).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: "Yes, it's my own year" }));

    await waitFor(() =>
      expect(setAccountAge).toHaveBeenCalledWith(
        'acc-1',
        CURRENT_YEAR - 2012,
      ),
    );
    expect(onResolved).toHaveBeenCalledWith(true);
  });

  it('reports isMinor=false from the response for an adult', async () => {
    setAccountAge.mockResolvedValue({ isMinor: false });
    const onResolved = vi.fn();
    await renderDobStep(onResolved);

    await pickBirthYear(1990);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith(false));
  });

  it('shows an error toast and does not resolve when the request fails', async () => {
    setAccountAge.mockRejectedValue(new Error('network down'));
    const onResolved = vi.fn();
    await renderDobStep(onResolved);

    await pickBirthYear(1990);
    await userEvent.click(screen.getByRole('button', { name: /continue/i }));

    await waitFor(() => expect(screen.getByText(/couldn't save/i)).toBeInTheDocument());
    expect(onResolved).not.toHaveBeenCalled();
  });
});

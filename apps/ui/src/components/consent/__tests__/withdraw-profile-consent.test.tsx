import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryKeys } from '@/lib/query-keys';
import { ProfileRowActions } from '@/components/layout/profile-row-actions';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const withdrawConsent = vi.fn();
vi.mock('@/lib/consent-api', () => ({ withdrawConsent: (...a: unknown[]) => withdrawConsent(...a) }));
vi.mock('@/lib/item-api', () => ({ setItemLifecycle: vi.fn() }));
import { toast } from 'sonner';

const liveProfile = {
  item_id: 'p-1', item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0',
  item_instance_url: null, item_schema_url: null, item_state: {}, item_locations: [],
  created_at: '', updated_at: '', lifecycle_status: 'live' as const,
};

function renderRow(over: { consentWithdrawable?: boolean; status?: 'live' | 'paused' | 'draft' } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.profileConsent('blue_dot'), new Set(['p-1', 'p-2']));
  const onChanged = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ProfileRowActions
          profile={{ ...liveProfile, lifecycle_status: over.status ?? 'live' }}
          pauseEnabled
          consentWithdrawable={over.consentWithdrawable ?? true}
          onEdit={() => {}}
          onChanged={onChanged}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { client, onChanged };
}

describe('withdrawing profile consent (signals-dpg#1061)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks first, then withdraws, drops the profile from the consented set and refreshes', async () => {
    withdrawConsent.mockResolvedValue({});
    const { client, onChanged } = renderRow();

    await userEvent.click(screen.getByTestId('withdraw-consent'));
    expect(await screen.findByText('Withdraw consent for this profile?')).toBeInTheDocument();
    expect(screen.getByText(/nothing is deleted/i)).toBeInTheDocument();
    expect(withdrawConsent).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Withdraw consent' }));

    await waitFor(() =>
      expect(withdrawConsent).toHaveBeenCalledWith({ network: 'blue_dot', category: 'profile_creation', item_id: 'p-1' }),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect([...(client.getQueryData<Set<string>>(queryKeys.profileConsent('blue_dot')) ?? [])]).toEqual(['p-2']);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/paused/i));
  });

  it('cancel sends nothing', async () => {
    renderRow();
    await userEvent.click(screen.getByTestId('withdraw-consent'));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(withdrawConsent).not.toHaveBeenCalled();
  });

  it('a failed withdrawal says so and keeps the profile as it was', async () => {
    withdrawConsent.mockRejectedValue(new Error('down'));
    const { onChanged } = renderRow();
    await userEvent.click(screen.getByTestId('withdraw-consent'));
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw consent' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not withdraw consent. Try again.'));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('is offered only on a live profile whose domain gates on consent', () => {
    renderRow({ consentWithdrawable: false });
    expect(screen.queryByTestId('withdraw-consent')).toBeNull();
  });

  it('is not offered on a paused profile', () => {
    renderRow({ status: 'paused' });
    expect(screen.queryByTestId('withdraw-consent')).toBeNull();
  });
});

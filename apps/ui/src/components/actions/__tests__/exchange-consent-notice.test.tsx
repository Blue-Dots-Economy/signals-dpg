import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Action } from '@/lib/action-api';
import type { DotActionSchema } from '@/engine/types';

/**
 * The full exchange consent notice: read before the tick box unlocks, in the
 * Apply dialog (exchange_initiate) and the response dialog (exchange_accept).
 */

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOpts?: unknown) => (typeof fallbackOrOpts === 'string' ? fallbackOrOpts : key),
  }),
}));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@/theme/theme-provider', () => ({ useNetworkTheme: () => ({ brand: 'standard' }) }));
vi.mock('@/contexts/auth-context', () => ({ useAuth: () => ({ user: { id: 'u1' }, signOut: vi.fn() }) }));
vi.mock('@/hooks/use-exchange-actions-enabled', () => ({ useExchangeActionsEnabled: () => true }));

// Reading is driven by scroll geometry, which jsdom does not lay out.
const reading = { allRead: false };
vi.mock('@/components/consent/read-progress', () => ({
  useReadProgress: () => ({
    readIds: reading.allRead ? ['exchange-notice'] : [],
    currentId: 'exchange-notice',
    fillPercent: reading.allRead ? 100 : 20,
    allRead: reading.allRead,
  }),
}));

const notice = (stage: string, version: number) => ({
  current_version: version,
  versions: [
    { version: 1, statement: `old ${stage}` },
    {
      version,
      title: `${stage} notice for __EXCHANGE__`,
      content: `**1. Who receives your details** This __COUNTERPARTY__ is on __EXCHANGE__.`,
      statement: `I have read this notice (${stage}) for this __COUNTERPARTY__ on __EXCHANGE__.`,
    },
  ],
});
vi.mock('@/hooks/use-consent-config', () => ({
  useConsentConfig: () => ({
    config: {
      actions: {
        apply: {
          initiate: { current_version: 1, versions: [{ version: 1, statement: 'Plain initiate.' }] },
          accept: { current_version: 1, versions: [{ version: 1, statement: 'Plain accept.' }] },
          exchange_initiate: notice('initiate', 2),
          exchange_accept: notice('accept', 2),
        },
      },
    },
  }),
}));
const networkConfig = {
  id: 'blue_dot',
  domains: [],
  actions: { apply: { interactions: [{ from_domain: 'seeker', to_domain: 'provider', reveals_pii_on_status: ['accepted'] }] } },
};
vi.mock('@/hooks/use-network-config', () => ({ useNetworkConfig: () => ({ data: networkConfig }) }));
const mutate = vi.fn();
vi.mock('@/hooks/use-actions', () => ({
  actionKeys: { all: ['actions'] },
  useUpdateActionStatus: () => ({ isPending: false, mutate }),
}));

import { ActionModal } from '../action-modal';
import { ActionStatusUpdater } from '../action-status-updater';

const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);
const schema = { action_type: 'apply', from_domain: 'seeker', to_domain: 'provider', reveals_pii_on_status: [] } as unknown as DotActionSchema;

beforeEach(() => {
  vi.clearAllMocks();
  reading.allRead = false;
});

describe('Apply on a copy with a full notice (exchange_initiate)', () => {
  it('shows the notice with the exchange and counterparty filled in, and the statement as the tick label', () => {
    wrap(<ActionModal open onOpenChange={() => {}} actionSchema={schema} onSubmit={vi.fn()} exchange="exchange-b.local" />);

    expect(screen.getByText('initiate notice for exchange-b.local')).toBeInTheDocument();
    expect(screen.getByTestId('exchange-consent-reader')).toHaveTextContent('This provider is on exchange-b.local.');
    expect(screen.getByLabelText('I have read this notice (initiate) for this provider on exchange-b.local.')).toBeInTheDocument();
    expect(screen.queryByText(/old initiate|Plain initiate/)).not.toBeInTheDocument();
  });

  it('keeps the box locked until the notice is read, then sends the notice version', () => {
    const onSubmit = vi.fn();
    const view = wrap(<ActionModal open onOpenChange={() => {}} actionSchema={schema} onSubmit={onSubmit} exchange="exchange-b.local" />);

    const box = screen.getByRole('checkbox');
    expect(box).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'actions.modal_confirm' }));
    expect(onSubmit).not.toHaveBeenCalled();

    reading.allRead = true;
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ActionModal open onOpenChange={() => {}} actionSchema={schema} onSubmit={onSubmit} exchange="exchange-b.local" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'actions.modal_confirm' }));
    expect(onSubmit).toHaveBeenCalledWith({ __consent: { acknowledged: true, version: 2, brand: null } });
  });
});

const received = {
  action_id: 'a1',
  action_type: 'apply',
  action_status: 'requested',
  source_item_network: 'exchange-a.local',
  source_item_domain: 'seeker',
  source_item_type: 'profile_1.0',
  target_item_network: 'blue_dot',
  target_item_domain: 'provider',
  target_item_type: 'profile_1.0',
  ownership_roles: ['received'],
  exchange: 'exchange-a.local',
} as unknown as Action;

describe('Response to a request from another exchange with a full notice (exchange_accept)', () => {
  it('shows the notice, locks the box until read, then sends the consent', () => {
    reading.allRead = true;
    wrap(<ActionStatusUpdater action={received} open onOpenChange={() => {}} suggestedStatus="accepted" />);

    expect(screen.getByText('accept notice for exchange-a.local')).toBeInTheDocument();
    expect(screen.getByTestId('exchange-consent-reader')).toHaveTextContent('This seeker is on exchange-a.local.');

    fireEvent.click(screen.getByRole('button', { name: /submit/i }));
    expect(mutate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('I have read this notice (accept) for this seeker on exchange-a.local.'));
    fireEvent.click(screen.getByRole('button', { name: /submit/i }));
    expect(mutate.mock.calls[0]![0]).toEqual({
      action_id: 'a1',
      action_status: 'accepted',
      consent: { acknowledged: true, version: 2, brand: null },
    });
  });

  it('does not let the box be ticked before the notice is read', () => {
    wrap(<ActionStatusUpdater action={received} open onOpenChange={() => {}} suggestedStatus="rejected" />);

    const box = screen.getByRole('checkbox');
    expect(box).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(box);
    fireEvent.click(screen.getByRole('button', { name: /submit/i }));
    expect(mutate).not.toHaveBeenCalled();
  });
});

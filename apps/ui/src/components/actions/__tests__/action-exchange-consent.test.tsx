import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Action } from '@/lib/action-api';
import type { DotActionSchema } from '@/engine/types';

/**
 * Consent between exchanges: perform on a copy asks for `exchange_initiate`
 * (C112), and every response to another exchange's request asks for
 * `exchange_accept`, with the box ticked before the confirm goes through.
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

const consentActions: Record<string, unknown> = {
  apply: {
    initiate: { current_version: 1, versions: [{ version: 1, statement: 'Plain initiate for __COUNTERPARTY__.' }] },
    accept: { current_version: 1, versions: [{ version: 1, statement: 'Plain accept for __COUNTERPARTY__.' }] },
    exchange_initiate: {
      current_version: 3,
      versions: [{ version: 3, statement: 'Share with this __COUNTERPARTY__ on __EXCHANGE__.' }],
    },
    exchange_accept: {
      current_version: 2,
      versions: [{ version: 2, statement: 'Request from __EXCHANGE__ to this __COUNTERPARTY__.' }],
    },
  },
  // No exchange statements configured.
  connect: {
    initiate: { current_version: 1, versions: [{ version: 1, statement: 'Plain connect.' }] },
    accept: { current_version: 1, versions: [{ version: 1, statement: 'Plain connect accept.' }] },
  },
};
vi.mock('@/hooks/use-consent-config', () => ({
  useConsentConfig: () => ({ config: { actions: consentActions } }),
}));
// A stable object: a new one per render would reset the ticked box.
const networkConfig = {
  id: 'blue_dot',
  domains: [],
  actions: {
    apply: { interactions: [{ from_domain: 'seeker', to_domain: 'provider', reveals_pii_on_status: ['accepted'] }] },
  },
};
vi.mock('@/hooks/use-network-config', () => ({
  useNetworkConfig: () => ({ data: networkConfig }),
}));

const mutate = vi.fn();
vi.mock('@/hooks/use-actions', () => ({
  actionKeys: { all: ['actions'] },
  useUpdateActionStatus: () => ({ isPending: false, mutate }),
}));

import { ActionModal } from '../action-modal';
import { ActionStatusUpdater } from '../action-status-updater';
import { ActionHandler } from '../action-handler';

const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

const schema = (type: string): DotActionSchema =>
  ({ action_type: type, from_domain: 'seeker', to_domain: 'provider', reveals_pii_on_status: [] }) as unknown as DotActionSchema;

beforeEach(() => vi.clearAllMocks());

describe('ActionModal on a copy (exchange_initiate)', () => {
  it('shows the exchange statement with the exchange filled in, and sends its version', () => {
    const onSubmit = vi.fn();
    wrap(<ActionModal open onOpenChange={() => {}} actionSchema={schema('apply')} onSubmit={onSubmit} exchange="exchange-b.local" />);

    expect(screen.getByText('Share with this provider on exchange-b.local.')).toBeInTheDocument();
    expect(screen.queryByText(/Plain initiate/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'actions.modal_confirm' }));
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'actions.modal_confirm' }));
    expect(onSubmit).toHaveBeenCalledWith({ __consent: { acknowledged: true, version: 3, brand: null } });
  });

  it('keeps the ordinary initiate statement off a local target', () => {
    wrap(<ActionModal open onOpenChange={() => {}} actionSchema={schema('apply')} onSubmit={vi.fn()} />);

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('shows an empty statement, as a missing initiate does, when the config has no exchange statement', () => {
    wrap(<ActionModal open onOpenChange={() => {}} actionSchema={schema('connect')} onSubmit={vi.fn()} exchange="exchange-b.local" />);

    expect(screen.getByRole('checkbox')).toBeInTheDocument();
    expect(screen.queryByText(/Plain connect/)).not.toBeInTheDocument();
  });
});

const received = (over: Partial<Action> = {}): Action =>
  ({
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
    ...over,
  }) as unknown as Action;

const updater = (action: Action, status: string) =>
  wrap(<ActionStatusUpdater action={action} open onOpenChange={() => {}} suggestedStatus={status} />);

describe('ActionStatusUpdater on a request from another exchange (exchange_accept)', () => {
  it.each(['rejected', 'accepted'])('%s: shows the statement, refuses confirm until ticked, sends consent', (status) => {
    updater(received(), status);

    expect(screen.getByText('Request from exchange-a.local to this seeker.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /submit/i }));
    expect(mutate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /submit/i }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0]![0]).toEqual({
      action_id: 'a1',
      action_status: status,
      consent: { acknowledged: true, version: 2, brand: null },
    });
  });

  it('asks nothing for a reject on an ordinary received row', () => {
    updater(received({ exchange: undefined, source_item_network: 'blue_dot' }), 'rejected');

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('asks nothing when the owner of a copy cancels it', () => {
    updater(
      received({ ownership_roles: ['initiated'], source_item_network: 'blue_dot', target_item_network: 'exchange-b.local', exchange: 'exchange-b.local' }),
      'cancelled',
    );

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /submit/i }));
    expect(mutate.mock.calls[0]![0]).toEqual({ action_id: 'a1', action_status: 'cancelled' });
  });
});

describe('ActionHandler on a copy', () => {
  const run = (exchangeOf: (id: string) => string | null) => {
    const onActionSubmit = vi.fn();
    wrap(
      <ActionHandler onActionSubmit={onActionSubmit} exchangeOf={exchangeOf}>
        {(trigger) => <button onClick={() => trigger('apply', schema('apply'), 't1')}>go</button>}
      </ActionHandler>,
    );
    fireEvent.click(screen.getByText('go'));
    return onActionSubmit;
  };

  it('opens the consent dialog even when the action has no form', () => {
    const onActionSubmit = run(() => 'exchange-b.local');

    expect(screen.getByText('Share with this provider on exchange-b.local.')).toBeInTheDocument();
    expect(onActionSubmit).not.toHaveBeenCalled();
  });

  it('still submits straight away on a local target without a form', () => {
    const onActionSubmit = run(() => null);

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(onActionSubmit).toHaveBeenCalledTimes(1);
  });
});

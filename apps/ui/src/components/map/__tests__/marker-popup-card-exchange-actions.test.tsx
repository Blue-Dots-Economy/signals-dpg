import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MapMarker } from '@/engine/types';
import type { Item } from '@/lib/item-api';
import { MarkerPopupCard } from '../marker-popup-card';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, d?: string, o?: { name?: string }) => (d ?? _k).replace('{{name}}', o?.name ?? ''),
  }),
}));

vi.mock('@/components/share/share-profile-button', () => ({
  ShareProfileButton: () => <button type="button">Share</button>,
}));

vi.mock('@/hooks/use-match-score', () => ({
  useMatchScore: () => ({ score: null, isLoading: false, calculate: vi.fn(), recalculate: vi.fn() }),
}));

const marker: MapMarker = {
  id: 'copy-1#0',
  lat: 12.9,
  lng: 77.6,
  label: 'Data entry operator',
  data: { title: 'Data entry operator' },
  precision: 'exact',
  domain: 'provider',
};
const localItem = { item_id: 'me', item_state: { name: 'Me' } } as unknown as Item;
const action = { action_type: 'apply' } as unknown as NonNullable<
  React.ComponentProps<typeof MarkerPopupCard>['actions']
>[number];

function renderCopy(over: Partial<React.ComponentProps<typeof MarkerPopupCard>> = {}) {
  const onConnect = vi.fn();
  render(
    <MarkerPopupCard
      marker={marker}
      originExchangeName="Exchange A"
      actions={[action]}
      onConnect={onConnect}
      localItem={localItem}
      networkItem={localItem}
      {...over}
    />,
  );
  return onConnect;
}

describe('MarkerPopupCard, actions on another exchange\'s record', () => {
  it('shows the configured action on a copy when the flag is on, without match score or Share', async () => {
    const onConnect = renderCopy({ exchangeActionsEnabled: true });

    expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
    expect(screen.queryByText('See match score')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'from Exchange A' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /apply/i }));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it('disables the action on a copy with an open action', () => {
    renderCopy({ exchangeActionsEnabled: true, connectDisabled: true });

    expect(screen.getByRole('button', { name: /apply/i })).toBeDisabled();
  });

  it('shows no action on a copy when the flag is off', () => {
    renderCopy({ exchangeActionsEnabled: false });

    expect(screen.queryByRole('button', { name: /apply/i })).not.toBeInTheDocument();
  });
});

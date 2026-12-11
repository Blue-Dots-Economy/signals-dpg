import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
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
const action = {
  action_type: 'apply',
  target_domain: 'provider',
} as unknown as NonNullable<React.ComponentProps<typeof MarkerPopupCard>['actions']>[number];

describe('MarkerPopupCard for another exchange\'s record (R1.5 T12)', () => {
  it('shows "from <name>" in place of Share, with no actions or match score', () => {
    render(
      <MarkerPopupCard
        marker={marker}
        originExchangeName="Exchange A"
        actions={[action]}
        onConnect={vi.fn()}
        onViewDetails={vi.fn()}
        localItem={localItem}
        networkItem={localItem}
      />,
    );

    // The globe badge is the only control: no actions, no Share.
    expect(screen.getAllByRole('button')).toEqual([screen.getByRole('button', { name: 'from Exchange A' })]);
  });

  it('keeps Share and the actions for this exchange\'s own record', () => {
    render(
      <MarkerPopupCard marker={marker} actions={[action]} onConnect={vi.fn()} />,
    );

    expect(screen.queryByTestId('exchange-origin')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /apply/i })).toBeInTheDocument();
  });
});

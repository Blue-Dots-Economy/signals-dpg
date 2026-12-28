import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CardGrid } from '../card-grid';

/**
 * Acting on another exchange's record (a copy), behind `exchangeActionsEnabled`:
 * the configured actions show on the copy; match score, Share and bulk select
 * stay hidden.
 */

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }) }));

vi.mock('@/components/cards/domain-card', () => ({
  DomainCard: (props: {
    actions?: Array<{ action_type: string }>;
    onAction?: (type: string, schema: unknown) => void;
    shareItem?: { item_id: string } | null;
    originExchangeName?: string;
    actionsDisabled?: boolean;
  }) => (
    <div
      data-testid="dc"
      data-actions={(props.actions ?? []).map((a) => a.action_type).join(',')}
      data-share={props.shareItem?.item_id ?? ''}
      data-origin={props.originExchangeName ?? ''}
      data-disabled={String(props.actionsDisabled ?? false)}
    >
      <button type="button" onClick={() => props.onAction?.('connect', props.actions?.[0])}>
        act
      </button>
    </div>
  ),
}));

vi.mock('@/components/match-score', () => ({ MatchScoreCard: () => <div data-testid="msc" /> }));

vi.mock('@/components/selection/selectable-card', () => ({
  SelectableCard: (props: { selectable: boolean; children: React.ReactNode }) => (
    <div data-testid="selectable" data-selectable={String(props.selectable)}>
      {props.children}
    </div>
  ),
}));

vi.mock('@/lib/match-score-config', () => ({ shouldRenderMatchScoreCard: () => true }));

const copy = {
  item_id: 'item-1',
  item_network: 'exchange-b.local',
  item_domain: 'provider',
  item_type: 'job_posting_1.0',
  item_instance_url: null,
  item_schema_url: null,
  item_state: { title: 'Driver' },
  item_locations: [],
  created_at: '',
  updated_at: '',
  lifecycle_status: 'live' as const,
};
const connect = { action_type: 'connect' } as never;

function renderCopy(over: Partial<React.ComponentProps<typeof CardGrid>> = {}) {
  const onAction = vi.fn();
  render(
    <CardGrid
      schema={{ type: 'object', properties: {} }}
      items={[{ id: 'item-1', data: { title: 'Driver' } }]}
      fullItems={[copy]}
      networkId="blue_dot"
      actions={[connect]}
      onAction={onAction}
      selection={{ selectMode: false, isSelected: () => false, canSelect: () => true, toggle: () => {} }}
      {...over}
    />,
  );
  return onAction;
}

describe('CardGrid, actions on other exchanges\' records', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the configured actions on a copy when the flag is on', () => {
    const onAction = renderCopy({ exchangeActionsEnabled: true });

    const card = screen.getByTestId('dc');
    expect(card).toHaveAttribute('data-actions', 'connect');
    expect(card).toHaveAttribute('data-origin', 'exchange-b.local');
    screen.getByRole('button', { name: 'act' }).click();
    expect(onAction).toHaveBeenCalledWith('item-1', 'connect', expect.anything());
  });

  it('keeps match score, Share and bulk select off a copy even when the flag is on', () => {
    renderCopy({ exchangeActionsEnabled: true });

    expect(screen.queryByTestId('msc')).not.toBeInTheDocument();
    expect(screen.getByTestId('dc')).toHaveAttribute('data-share', '');
    expect(screen.getByTestId('selectable')).toHaveAttribute('data-selectable', 'false');
  });

  it('disables the actions on a copy that already has an open action', () => {
    renderCopy({ exchangeActionsEnabled: true, openActionItemIds: new Set(['item-1']) });

    expect(screen.getByTestId('dc')).toHaveAttribute('data-disabled', 'true');
  });

  it('leaves a copy read-only when the flag is off or absent', () => {
    renderCopy({ exchangeActionsEnabled: false });
    expect(screen.getByTestId('dc')).toHaveAttribute('data-actions', '');
  });

  it('leaves a copy read-only by default', () => {
    renderCopy();
    expect(screen.getByTestId('dc')).toHaveAttribute('data-actions', '');
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CardGrid } from '../card-grid';

/**
 * Discover with other exchanges' records (R1.5): another exchange's record is a
 * read-only copy. It is tagged with where it comes from, and has no actions, no
 * match score, no Share and no bulk select.
 */

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }) }));

vi.mock('@/components/cards/domain-card', () => ({
  DomainCard: (props: {
    actions?: unknown[];
    onAction?: unknown;
    shareItem?: { item_id: string } | null;
    originExchangeName?: string;
  }) => (
    <div
      data-testid="dc"
      data-actions={String(props.actions?.length ?? 0)}
      data-on-action={String(typeof props.onAction === 'function')}
      data-share={props.shareItem?.item_id ?? ''}
      data-origin={props.originExchangeName ?? ''}
    />
  ),
}));

vi.mock('@/components/match-score', () => ({
  MatchScoreCard: () => <div data-testid="msc" />,
}));

vi.mock('@/components/selection/selectable-card', () => ({
  SelectableCard: (props: { selectable: boolean; children: React.ReactNode }) => (
    <div data-testid="selectable" data-selectable={String(props.selectable)}>
      {props.children}
    </div>
  ),
}));

const shouldRenderMatchScoreCard = vi.fn();
vi.mock('@/lib/match-score-config', () => ({
  shouldRenderMatchScoreCard: (...args: unknown[]) => shouldRenderMatchScoreCard(...args),
}));

const base = {
  item_id: 'item-1',
  item_network: 'blue_dot',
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

function renderOne(fullItem: typeof base & Record<string, unknown>) {
  render(
    <CardGrid
      schema={{ type: 'object', properties: {} }}
      items={[{ id: 'item-1', data: { title: 'Driver' } }]}
      fullItems={[fullItem]}
      networkId="blue_dot"
      actions={[connect]}
      onAction={() => {}}
      selection={{
        selectMode: false,
        isSelected: () => false,
        canSelect: () => true,
        toggle: () => {},
      }}
    />,
  );
}

describe('CardGrid with records from other exchanges (R1.5)', () => {
  beforeEach(() => {
    // A copy must not reach the match-score card even when one would render.
    shouldRenderMatchScoreCard.mockReturnValue(true);
  });

  it('tags another exchange\'s record and leaves it read-only', () => {
    // A copy is stored under the id of the exchange that holds it.
    renderOne({ ...base, item_network: 'exchange-b.local', created_by: 'system' });

    const card = screen.getByTestId('dc');
    expect(card).toHaveAttribute('data-origin', 'exchange-b.local');
    expect(card).toHaveAttribute('data-actions', '0');
    expect(card).toHaveAttribute('data-on-action', 'false');
    expect(card).toHaveAttribute('data-share', '');
    expect(screen.queryByTestId('msc')).not.toBeInTheDocument();
    expect(screen.getByTestId('selectable')).toHaveAttribute('data-selectable', 'false');
  });

  it('leaves this exchange\'s own record untagged and actionable', () => {
    shouldRenderMatchScoreCard.mockReturnValue(false);
    renderOne(base);

    const card = screen.getByTestId('dc');
    expect(card).toHaveAttribute('data-origin', '');
    expect(card).toHaveAttribute('data-actions', '1');
    expect(card).toHaveAttribute('data-share', 'item-1');
    expect(screen.getByTestId('selectable')).toHaveAttribute('data-selectable', 'true');
  });

  it('treats a record without exchange fields (no exchange layer, or the fallback) as its own', () => {
    renderOne({ ...base });

    expect(screen.getByTestId('msc')).toBeInTheDocument();
    expect(screen.queryByTestId('dc')).not.toBeInTheDocument();
  });
});

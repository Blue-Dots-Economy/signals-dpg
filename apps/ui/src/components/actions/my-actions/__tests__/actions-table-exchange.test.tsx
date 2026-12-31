import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Action } from '@/lib/action-api';
import { getStatusStyle } from '@/components/actions/action-card';
import { COLUMN_IDS, type ColumnId } from '../my-actions-toolbar';
import { ActionsTable } from '../actions-table';

/**
 * "My actions" rows that cross exchanges: tagged with the exchange, never
 * selectable; a sent copy can be withdrawn while unanswered and shows contact
 * once answered; a received request is answered one by one. A counterparty
 * whose copy expired reads "No longer available".
 */

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallbackOrOpts?: unknown, opts?: Record<string, unknown>) => {
      const fallback = typeof fallbackOrOpts === 'string' ? fallbackOrOpts : key;
      const vars = (typeof fallbackOrOpts === 'object' ? fallbackOrOpts : opts) as Record<string, unknown> | undefined;
      return fallback.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars?.[k] ?? ''));
    },
  }),
}));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));

const row = (id: string, over: Partial<Action> = {}): Action =>
  ({
    action_id: id,
    action_type: 'apply',
    action_status: 'created',
    ownership_roles: ['initiated'],
    source_item_id: 'me',
    source_item_network: 'blue_dot',
    source_item_domain: 'seeker',
    source_item_type: 't',
    source_item_name: 'Me',
    target_item_id: `p-${id}`,
    target_item_network: 'blue_dot',
    target_item_domain: 'provider',
    target_item_type: 't',
    target_item_name: 'ABC ltd',
    updated_at: '2026-09-01T09:00:00Z',
    created_at: '2026-09-01T09:00:00Z',
    requirements_snapshot: {},
    ...over,
  }) as unknown as Action;

const columns = Object.fromEntries(COLUMN_IDS.map((c) => [c, true])) as Record<ColumnId, boolean>;
const onCommand = vi.fn();
const onTogglePage = vi.fn();

function renderTable(rows: Action[], over: Partial<React.ComponentProps<typeof ActionsTable>> = {}) {
  return render(
    <ActionsTable
      rows={rows}
      total={rows.length}
      page={1}
      per={10}
      columns={columns}
      sort="recent"
      isLoading={false}
      isError={false}
      pendingStatuses={['created']}
      exportStatuses={['accepted', 'completed']}
      canExport
      networkId="blue_dot"
      domainLabel={(d) => (d === 'seeker' ? 'Seeker' : 'Provider')}
      profileLabel={() => 'My profile'}
      fieldLabel={(_d, f) => f}
      statusLabel={(s) => s}
      selected={new Set()}
      bulkCommands={[]}
      onPage={vi.fn()}
      onPer={vi.fn()}
      onSort={vi.fn()}
      onRetry={vi.fn()}
      onToggle={vi.fn()}
      onTogglePage={onTogglePage}
      onSelectAll={vi.fn()}
      onClearSelection={vi.fn()}
      onCommand={onCommand}
      {...over}
    />,
  );
}

const rowOf = (name: string | RegExp) => screen.getByText(name).closest('tr') as HTMLElement;

beforeEach(() => vi.clearAllMocks());

describe('ActionsTable, rows on another exchange\'s record', () => {
  const copyRow = row('c1', { target_item_network: 'exchange-b.local', target_item_name: 'Remote Co' });

  it('tags the row with the exchange it is on', () => {
    renderTable([copyRow]);

    expect(within(rowOf('Remote Co')).getByRole('button', { name: 'from exchange-b.local' })).toBeInTheDocument();
  });

  it('offers withdraw and the profile, no export or selection, while the copy is unanswered', async () => {
    renderTable([row('c0', { target_item_network: 'exchange-b.local', target_item_name: 'Remote Co', action_status: 'requested' })], {
      pendingStatuses: ['created'],
    });

    const r = rowOf('Remote Co');
    expect(within(r).queryByRole('button', { name: /^Select / })).not.toBeInTheDocument();
    await userEvent.click(within(r).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByText('Withdraw')).toBeInTheDocument();
    // As for a local row: the shared profile, from this exchange's copy.
    expect(screen.getByText('View profile')).toBeInTheDocument();
    expect(screen.queryByText(/export/i)).not.toBeInTheDocument();
  });

  it('offers contact details, not withdraw, once the copy is answered with a reveal status', async () => {
    renderTable([row('c3', { target_item_network: 'exchange-b.local', target_item_name: 'Remote Co', action_status: 'accepted' })]);

    await userEvent.click(within(rowOf('Remote Co')).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByText('View profile')).toBeInTheDocument();
    expect(screen.queryByText('Withdraw')).not.toBeInTheDocument();
    expect(screen.queryByText(/export/i)).not.toBeInTheDocument();
  });

  it('offers only the profile for a refused copy, as for a local row', async () => {
    renderTable([row('c4', { target_item_network: 'exchange-b.local', target_item_name: 'Remote Co', action_status: 'rejected' })]);

    await userEvent.click(within(rowOf('Remote Co')).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByText('View profile')).toBeInTheDocument();
    expect(screen.queryByText('Withdraw')).not.toBeInTheDocument();
  });

  describe('a request received from another exchange', () => {
    const incoming = row('i1', {
      ownership_roles: ['received'],
      source_item_network: 'exchange-a.local',
      source_item_name: 'Asha',
      target_item_network: 'blue_dot',
      target_item_name: 'My org',
      action_status: 'created',
      exchange: 'exchange-a.local',
    });

    it('is tagged "from <exchange>", not selectable, and answered one by one', () => {
      renderTable([incoming]);

      const tag = screen.getByRole('button', { name: 'from exchange-a.local' });
      expect(tag).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Select Asha/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument();
      // The sender's shared profile opens from this exchange's copy, as for a local row.
      expect(screen.getByRole('button', { name: 'View profile' })).toBeInTheDocument();
    });

    it('leaves it out of "select page" while an ordinary received row stays selectable', async () => {
      const local = row('i2', { ownership_roles: ['received'], source_item_name: 'Ben', action_status: 'created' });
      renderTable([incoming, local]);

      await userEvent.click(screen.getByRole('button', { name: 'Select page' }));
      expect(onTogglePage).toHaveBeenCalledWith(['i2'], true);
    });

    it('offers contact details once accepted', async () => {
      renderTable([{ ...incoming, action_status: 'accepted' }]);

      await userEvent.click(within(rowOf('Asha')).getByRole('button', { name: 'More actions' }));
      expect(await screen.findByText('View profile')).toBeInTheDocument();
    });
  });

  it('keeps the menu, with status change and contact details, on an ordinary row', async () => {
    renderTable([row('l1')]);

    const r = rowOf('ABC ltd');
    expect(within(r).queryByTestId('exchange-origin')).not.toBeInTheDocument();
    await userEvent.click(within(r).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByText('Withdraw')).toBeInTheDocument();
    expect(screen.getByText('View profile')).toBeInTheDocument();
  });

  it('shows "No longer available" when the copy expired and its name is gone', () => {
    renderTable([row('c2', { target_item_network: 'exchange-b.local', target_item_name: null })]);

    expect(screen.getByText('No longer available')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'from exchange-b.local' })).toBeInTheDocument();
  });

  it('does not use that label for an ordinary row without a name', () => {
    renderTable([row('l2', { target_item_name: null })]);

    expect(screen.queryByText('No longer available')).not.toBeInTheDocument();
    // The name falls back to the domain label, next to the same label under it.
    expect(screen.getAllByText('Provider').length).toBeGreaterThanOrEqual(2);
  });

  it('leaves copy rows out of "select page"', async () => {
    renderTable([row('l3'), copyRow]);

    await userEvent.click(screen.getByRole('button', { name: 'Select page' }));
    expect(onTogglePage).toHaveBeenCalledWith(['l3'], true);
  });

  it('does not tag a received action, even from another network', () => {
    renderTable([row('r1', { ownership_roles: ['received'], target_item_network: 'exchange-b.local' })]);

    expect(screen.queryByTestId('exchange-origin')).not.toBeInTheDocument();
  });
});

describe('a requested action', () => {
  it('shows as Pending, like a created one', () => {
    expect(getStatusStyle('requested').labelKey).toBe('actions.status_pill_pending');
    expect(getStatusStyle('requested').cls).toBe(getStatusStyle('pending').cls);
  });
});

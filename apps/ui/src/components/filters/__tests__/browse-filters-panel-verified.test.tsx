import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DotNetworkDomain } from '@/engine/types';
import { BrowseFiltersPanel } from '../browse-filters-panel';

const domain = {
  id: 'seeker',
  description: 'seeker',
  item_schemas: { 'profile_1.0': { type: 'object', properties: { name: { type: 'string' } } } },
} as unknown as DotNetworkDomain;

function renderPanel(viewMode: 'list' | 'map', verifiedOnly?: { selected: boolean; onChange: (s: boolean) => void }) {
  return render(
    <BrowseFiltersPanel domains={[domain]} selectedFields={{}} onFieldsChange={() => {}} viewMode={viewMode} verifiedOnly={verifiedOnly} />,
  );
}

describe('BrowseFiltersPanel — Verified only', () => {
  it('renders nothing on the map, where the filter does not apply', () => {
    const { container } = renderPanel('map', { selected: false, onChange: vi.fn() });
    expect(container.firstChild).toBeNull();
  });

  it('offers the Verified only chip in the list view even without enum fields', async () => {
    const onChange = vi.fn();
    renderPanel('list', { selected: false, onChange });
    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await userEvent.click(screen.getByRole('button', { name: /verified only/i }));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('counts a selected Verified only and clears it with Clear all', async () => {
    const onChange = vi.fn();
    renderPanel('list', { selected: true, onChange });
    expect(screen.getByLabelText(/1/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /filters/i }));
    await userEvent.click(screen.getByRole('button', { name: /clear all/i }));
    expect(onChange).toHaveBeenCalledWith(false);
  });
});

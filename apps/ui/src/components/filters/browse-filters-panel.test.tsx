import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { RJSFSchema } from '@rjsf/utils';
import type { DotNetworkDomain } from '@/engine/types';
import { BrowseFiltersPanel } from './browse-filters-panel';

// #394: dropped the `filterable: true` gate that used to make the MAP
// (`viewMode="map"`) offer a narrower facet set than the LIST. The panel now
// offers the SAME full set of declared, non-private enum fields regardless of
// `viewMode` — restoring pre-Map-PR behavior. A single domain
// (`domains.length === 1`) also hides the domain chip group, isolating these
// assertions to the enum-field behavior. See #360 for the proper long-term
// schema-driven search/filter declaration.
function domainWithPlainEnum(): DotNetworkDomain {
  return {
    id: 'seeker',
    description: 'seeker',
    item_schemas: {
      'profile_1.0': {
        type: 'object',
        properties: {
          preferred_language: { type: 'string', enum: ['en', 'hi', 'kn'] },
        },
      } as RJSFSchema,
    },
  } as DotNetworkDomain;
}

describe('BrowseFiltersPanel — same enum-field set on map and list (#394)', () => {
  it('renders the Filters trigger on the MAP for a plain (non-private) enum field with no filterable marker', () => {
    const domain = domainWithPlainEnum();
    render(
      <BrowseFiltersPanel
        domains={[domain]}
        selectedFields={{}}
        onFieldsChange={() => {}}
        viewMode="map"
      />,
    );
    expect(screen.getByRole('button', { name: /filters/i })).toBeInTheDocument();
  });

  it('renders the Filters trigger on the LIST for that same enum field (no regression)', () => {
    const domain = domainWithPlainEnum();
    render(
      <BrowseFiltersPanel
        domains={[domain]}
        selectedFields={{}}
        onFieldsChange={() => {}}
        viewMode="list"
      />,
    );
    expect(screen.getByRole('button', { name: /filters/i })).toBeInTheDocument();
  });

  it('renders nothing when the only enum field is `private: true` (the one remaining, security-motivated gate)', () => {
    const domain: DotNetworkDomain = {
      id: 'seeker',
      description: 'seeker',
      item_schemas: {
        'profile_1.0': {
          type: 'object',
          properties: {
            ssn_last_four: { type: 'string', enum: ['1234', '5678'], private: true },
          },
        } as RJSFSchema,
      },
    } as DotNetworkDomain;

    const { container } = render(
      <BrowseFiltersPanel
        domains={[domain]}
        selectedFields={{}}
        onFieldsChange={() => {}}
        viewMode="map"
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('BrowseFiltersPanel — SOURCE group (R1.5 T24)', () => {
  async function openPanel(source?: Parameters<typeof BrowseFiltersPanel>[0]['source']) {
    const user = (await import('@testing-library/user-event')).default.setup();
    render(
      <BrowseFiltersPanel
        domains={[domainWithPlainEnum()]}
        selectedFields={{}}
        onFieldsChange={() => {}}
        viewMode="list"
        source={source}
      />,
    );
    await user.click(screen.getByRole('button', { name: /filters/i }));
    return user;
  }

  it('shows This network and Other exchanges first, with counts, and picks one at a time', async () => {
    const onChange = vi.fn();
    const user = await openPanel({ onChange, totalLocal: 12, totalOther: 3 });

    const local = await screen.findByRole('button', { name: /this network \(12\)/i });
    const other = screen.getByRole('button', { name: /other exchanges \(3\)/i });
    expect(local).toHaveAttribute('aria-pressed', 'false');

    await user.click(other);
    expect(onChange).toHaveBeenLastCalledWith('other');
  });

  it('choosing the selected source again clears it, and it counts as an active filter', async () => {
    const onChange = vi.fn();
    const user = await openPanel({ value: 'local', onChange });

    const local = await screen.findByRole('button', { name: /^this network$/i });
    expect(local).toHaveAttribute('aria-pressed', 'true');
    await user.click(local);
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('for an exchange-only domain offers only Other exchanges, selected and fixed (R1.8)', async () => {
    const onChange = vi.fn();
    const user = await openPanel({ value: 'other', onChange, totalOther: 3, locked: true });

    const other = await screen.findByRole('button', { name: /other exchanges \(3\)/i });
    expect(other).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: /this network/i })).not.toBeInTheDocument();
    await user.click(other);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('has no SOURCE group without the exchange layer', async () => {
    await openPanel(undefined);
    expect(screen.queryByRole('button', { name: /other exchanges/i })).not.toBeInTheDocument();
  });
});

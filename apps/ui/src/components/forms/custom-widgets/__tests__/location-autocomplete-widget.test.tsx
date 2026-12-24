import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { WidgetProps } from '@rjsf/utils';
import type { GeoSuggestion } from '@/lib/geo/types';
import { GeoConfigError } from '@/lib/geo/geo-config-error';

// Geo provider is called on every keystroke — stub it so no network/geocoding runs.
const geo = vi.hoisted(() => ({
  suggest: vi.fn((): Promise<GeoSuggestion[]> => Promise.resolve([])),
  resolve: vi.fn((): Promise<{ lat: number; lng: number } | null> => Promise.resolve(null)),
}));
vi.mock('@/lib/geo/provider', () => ({
  getGeoProvider: () => ({ suggest: geo.suggest, resolve: geo.resolve }),
}));

import { LocationAutocompleteWidget } from '@/components/forms/custom-widgets/location-autocomplete-widget';

function renderWidget(overrides: Partial<WidgetProps> = {}) {
  const onChange = vi.fn();
  const props = {
    id: 'root_location',
    value: '',
    onChange,
    onBlur: vi.fn(),
    schema: {},
    options: {},
    label: 'Location',
    name: 'location',
    disabled: false,
    readonly: false,
    required: true,
    registry: { formContext: {} },
    ...overrides,
  } as unknown as WidgetProps;
  render(<LocationAutocompleteWidget {...props} />);
  return { onChange };
}

describe('LocationAutocompleteWidget — required validity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    geo.suggest.mockResolvedValue([]);
  });

  it('emits the typed string while there is text', () => {
    const { onChange } = renderWidget();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Bengaluru' } });
    expect(onChange).toHaveBeenLastCalledWith('Bengaluru');
  });

  it('emits undefined (not "") when cleared, so a required location goes back to invalid', () => {
    // Regression guard: an empty string counts as "present" for JSON-Schema
    // `required`, which previously let an emptied location publish an invalid profile.
    const { onChange } = renderWidget({ value: 'Bengaluru' });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });
});

describe('LocationAutocompleteWidget — configuration error', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.clearAllMocks();
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => error.mockRestore());

  it('shows an inline error when the pick fails on a configuration error, cleared by typing', async () => {
    geo.suggest.mockResolvedValue([{ label: 'Pune, Maharashtra', ref: 'ELOC1' }]);
    geo.resolve.mockRejectedValue(new GeoConfigError('no coordinates'));
    const onLocationResolved = vi.fn();
    renderWidget({
      options: { isPrimaryLocation: true },
      registry: { formContext: { onLocationResolved } } as unknown as WidgetProps['registry'],
    });

    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'Pune' } });
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Pune, Maharashtra' }));

    expect(await screen.findByText(/place search is not configured correctly/i)).toBeInTheDocument();
    expect(onLocationResolved).toHaveBeenLastCalledWith(null);

    fireEvent.change(input, { target: { value: 'Nashik' } });
    expect(screen.queryByText(/place search is not configured correctly/i)).toBeNull();
  });

  it('shows no error when the pick just has no point', async () => {
    geo.suggest.mockResolvedValue([{ label: 'Pune, Maharashtra', ref: 'ELOC1' }]);
    geo.resolve.mockResolvedValue(null);
    renderWidget({ options: { isPrimaryLocation: true } });

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Pune' } });
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Pune, Maharashtra' }));

    await waitFor(() => expect(geo.resolve).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/place search is not configured correctly/i)).toBeNull();
  });
});

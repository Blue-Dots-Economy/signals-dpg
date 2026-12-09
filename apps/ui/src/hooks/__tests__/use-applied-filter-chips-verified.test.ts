import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useAppliedFilterChips } from '../use-applied-filter-chips';
import { DEFAULT_BROWSE_AREA } from '@/lib/browse-discover';

function setup(selected: boolean) {
  const onChange = vi.fn();
  const hook = renderHook(() =>
    useAppliedFilterChips({
      search: '',
      setSearch: vi.fn(),
      activeFieldFilters: {},
      setFieldFilters: vi.fn(),
      fieldLabels: {},
      area: DEFAULT_BROWSE_AREA,
      setArea: vi.fn(),
      verifiedOnly: { selected, label: 'Verified', onChange },
    }),
  );
  return { hook, onChange };
}

describe('useAppliedFilterChips — Verified only', () => {
  it('adds no chip when Verified only is off', () => {
    expect(setup(false).hook.result.current.chips).toEqual([]);
  });

  it('adds a removable chip that turns the filter off', () => {
    const { hook, onChange } = setup(true);
    const [chip] = hook.result.current.chips;
    expect(chip).toEqual({ kind: 'facet', id: 'verified', label: 'Verified', removable: true });
    act(() => hook.result.current.onRemove(chip));
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('turns it off on Clear all', () => {
    const { hook, onChange } = setup(true);
    act(() => hook.result.current.onClearAll());
    expect(onChange).toHaveBeenCalledWith(false);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const settings = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/hooks/use-verification-settings', () => ({ useVerificationSettings: () => settings.value }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const { useVerifiedOnlyFilter } = await import('../use-verified-only-filter');

function setup(query: string, isListView = true) {
  const params = new URLSearchParams(query);
  const setSearchParams = vi.fn((update: (prev: URLSearchParams) => URLSearchParams) => {
    update(params);
  });
  const hook = renderHook(() =>
    useVerifiedOnlyFilter({ networkId: 'blue_dot', domain: 'seeker', isListView, searchParams: params, setSearchParams: setSearchParams as never }),
  );
  return { hook, params, setSearchParams };
}

describe('useVerifiedOnlyFilter', () => {
  it('offers nothing when verification is off', () => {
    settings.value = null;
    const { hook } = setup('verified=1');
    expect(hook.result.current).toEqual({ selected: false, control: undefined, chip: undefined });
  });

  it('offers nothing on the map view', () => {
    settings.value = { enabled: true };
    const { hook } = setup('verified=1', false);
    expect(hook.result.current.control).toBeUndefined();
  });

  it('reads and writes ?verified=1 in the list view', () => {
    settings.value = { enabled: true };
    const { hook, params } = setup('verified=1');
    expect(hook.result.current.selected).toBe(true);
    expect(hook.result.current.chip).toMatchObject({ selected: true, label: 'verification.status_verified' });
    act(() => hook.result.current.control?.onChange(false));
    expect(params.has('verified')).toBe(false);
    act(() => hook.result.current.control?.onChange(true));
    expect(params.get('verified')).toBe('1');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const verifying = vi.hoisted(() => ({ value: [] as string[] }));
vi.mock('@/hooks/use-verification-settings', () => ({
  useVerifyingDomains: (_network: string, domains: readonly string[]) => domains.filter((d) => verifying.value.includes(d)),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const { useVerifiedOnlyFilter } = await import('../use-verified-only-filter');

function setup(query: string, domains: string[] = ['seeker']) {
  const params = new URLSearchParams(query);
  const setSearchParams = vi.fn((update: (prev: URLSearchParams) => URLSearchParams) => {
    update(params);
  });
  const hook = renderHook(() =>
    useVerifiedOnlyFilter({ networkId: 'blue_dot', domains, searchParams: params, setSearchParams: setSearchParams as never }),
  );
  return { hook, params, setSearchParams };
}

describe('useVerifiedOnlyFilter', () => {
  it('offers nothing when no domain on screen uses verification', () => {
    verifying.value = [];
    const { hook } = setup('verified=1', ['seeker', 'provider']);
    expect(hook.result.current).toEqual({ selected: false, control: undefined, chip: undefined, verifyingDomains: [] });
  });

  it('is offered when one of several domains uses verification, and names that domain', () => {
    verifying.value = ['seeker'];
    const { hook } = setup('verified=1', ['seeker', 'provider']);
    expect(hook.result.current.selected).toBe(true);
    expect(hook.result.current.verifyingDomains).toEqual(['seeker']);
  });

  it('reads and writes ?verified=1', () => {
    verifying.value = ['seeker'];
    const { hook, params } = setup('verified=1');
    expect(hook.result.current.selected).toBe(true);
    expect(hook.result.current.chip).toMatchObject({ selected: true, label: 'verification.status_verified' });
    act(() => hook.result.current.control?.onChange(false));
    expect(params.has('verified')).toBe(false);
    act(() => hook.result.current.control?.onChange(true));
    expect(params.get('verified')).toBe('1');
  });
});

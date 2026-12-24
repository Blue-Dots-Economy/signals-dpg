import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ createApiClient: () => ({ get }) }));

const { useVerificationSettings } = await import('../use-verification-settings');

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

function serve(config: unknown) {
  get.mockResolvedValue({ data: [{ kind: 'network_config', network: 'blue_dot', schema: {} }, { kind: 'config', network: 'blue_dot', schema: config }] });
}

async function settingsFor(domain: string | undefined) {
  const { result } = renderHook(() => useVerificationSettings('blue_dot', domain), { wrapper });
  await waitFor(() => expect(get).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
  return result.current;
}

describe('useVerificationSettings', () => {
  beforeEach(() => get.mockReset());

  it('reads an enabled block, defaulting the confirmation and the optional list', async () => {
    serve({ domains: { seeker: { verification: { enabled: true, fields: { required: ['name'] } } } } });
    const { result } = renderHook(() => useVerificationSettings('blue_dot', 'seeker'), { wrapper });
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current).toEqual({
      enabled: true,
      level: 'verification',
      bulk_upload_confirmation: 'mandatory',
      fields: { required: ['name'], optional: [] },
    });
    expect(get).toHaveBeenCalledWith('/api/v1/network/schemas', { params: { network: 'blue_dot', include_config: 'true' } });
  });

  it('keeps an optional bulk confirmation and the optional fields', async () => {
    serve({ domains: { seeker: { verification: { enabled: true, bulk_upload_confirmation: 'optional', fields: { required: ['name'], optional: ['email'] } } } } });
    const { result } = renderHook(() => useVerificationSettings('blue_dot', 'seeker'), { wrapper });
    await waitFor(() => expect(result.current).not.toBeNull());
    expect(result.current).toMatchObject({ bulk_upload_confirmation: 'optional', fields: { optional: ['email'] } });
  });

  it.each([
    ['no config', null],
    ['no domains', {}],
    ['another domain', { domains: { provider: { verification: { enabled: true, fields: { required: [] } } } } }],
    ['no verification block', { domains: { seeker: {} } }],
    ['verification off', { domains: { seeker: { verification: { enabled: false, fields: { required: ['name'] } } } } }],
    ['bad required list', { domains: { seeker: { verification: { enabled: true, fields: { required: [1] } } } } }],
  ])('is null for %s', async (_label, config) => {
    serve(config);
    expect(await settingsFor('seeker')).toBeNull();
  });

  it('is null without a domain', async () => {
    serve({ domains: { seeker: { verification: { enabled: true, fields: { required: ['name'] } } } } });
    expect(await settingsFor(undefined)).toBeNull();
  });
});

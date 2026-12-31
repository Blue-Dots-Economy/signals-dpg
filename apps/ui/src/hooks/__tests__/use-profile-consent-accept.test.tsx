import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { toast } from 'sonner';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';
import { useProfileConsentAccept, type ProfileConsentAcceptArgs } from '../use-profile-consent-accept';

vi.mock('@/lib/consent-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/consent-api')>()),
  recordConsent: vi.fn(),
  guardianSignOff: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
import { guardianSignOff, recordConsent } from '@/lib/consent-api';

const network = 'blue_dot';
const rawConfig = {
  id: 'blue_dot',
  domains: [
    { id: 'seeker', guardian_consent_required: true },
    { id: 'browse', guardian_consent_required: false },
  ],
} as unknown as DotNetworkSchema;

let client: QueryClient;
function wrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function httpError(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('x', String(status), config, null, { status, statusText: '', headers: {}, config, data });
}

function args(over: Partial<ProfileConsentAcceptArgs> = {}): ProfileConsentAcceptArgs {
  return {
    network,
    brand: null,
    item: { item_id: 'item-1', item_domain: 'seeker', item_type: 'profile_1.0' },
    version: 2,
    isMinor: false,
    onDone: vi.fn(),
    ...over,
  };
}

describe('useProfileConsentAccept', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.networkConfig(network), rawConfig);
  });

  it("records the owner's own profile consent and promotes it", async () => {
    vi.mocked(recordConsent).mockResolvedValue({} as never);
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });
    const a = args({ brand: 'acme' });

    await act(() => result.current.accept(a));

    expect(recordConsent).toHaveBeenCalledWith({
      network,
      brand: 'acme',
      category: 'profile_creation',
      item_id: 'item-1',
      version: 2,
    });
    expect(guardianSignOff).not.toHaveBeenCalled();
    expect(a.onDone).toHaveBeenCalled();
    expect(client.getQueryData<Set<string>>(queryKeys.profileConsent(network))?.has('item-1')).toBe(true);
    expect(toast.success).toHaveBeenCalled();
  });

  it('says "saved as draft", not "now live", when the live profile limit held it', async () => {
    vi.mocked(recordConsent).mockResolvedValue({ message: 'Live limit reached' } as never);
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });

    await act(() => result.current.accept(args()));

    // The app's own copy, never the server's English sentence.
    expect(toast.warning).toHaveBeenCalledWith('Saved as draft', {
      description: expect.stringContaining('limit of live profiles'),
    });
    expect(JSON.stringify(vi.mocked(toast.warning).mock.calls)).not.toContain('Live limit reached');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows the same translated draft warning when a guardian's sign-off hits the live limit", async () => {
    vi.mocked(guardianSignOff).mockResolvedValue({ records: [], message: 'Live limit reached' } as never);
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });

    await act(() => result.current.accept(args({ isMinor: true })));

    expect(toast.warning).toHaveBeenCalledWith('Saved as draft', {
      description: expect.stringContaining('limit of live profiles'),
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("signs off a child's profile on a guardian-gated domain with POST /guardian-sign-offs", async () => {
    let release: (v: unknown) => void = () => {};
    vi.mocked(guardianSignOff).mockReturnValue(new Promise((r) => { release = r; }) as never);
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });
    const a = args({ isMinor: true });

    let done: Promise<void> = Promise.resolve();
    act(() => {
      done = result.current.accept(a);
    });
    // While the guardian code is asked, the caller hides its own prompt.
    await waitFor(() => expect(result.current.guardianActive).toBe(true));
    expect(guardianSignOff).toHaveBeenCalledWith({
      item_id: 'item-1',
      network,
      statements: [{ category: 'profile_creation', version: 2 }],
    });
    expect(recordConsent).not.toHaveBeenCalled();

    await act(async () => {
      release({ records: [] });
      await done;
    });
    expect(result.current.guardianActive).toBe(false);
    expect(a.onDone).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/child/i));
  });

  it("records a child's profile consent directly when the domain is not guardian-gated", async () => {
    vi.mocked(recordConsent).mockResolvedValue({} as never);
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });

    await act(() => result.current.accept(args({ isMinor: true, item: { item_id: 'i', item_domain: 'browse', item_type: 't' } })));

    expect(recordConsent).toHaveBeenCalled();
    expect(guardianSignOff).not.toHaveBeenCalled();
  });

  it('fails closed to the sign-off when the network config is not cached', async () => {
    client.removeQueries({ queryKey: queryKeys.networkConfig(network) });
    vi.mocked(guardianSignOff).mockResolvedValue({ records: [] } as never);
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });

    await act(() => result.current.accept(args({ isMinor: true, item: { item_id: 'i', item_domain: 'browse', item_type: 't' } })));

    expect(guardianSignOff).toHaveBeenCalled();
  });

  it('on 409 CONSENT_VERSION_STALE refetches the statement and keeps the prompt open', async () => {
    vi.mocked(recordConsent).mockRejectedValue(httpError(409, { error: 'CONSENT_VERSION_STALE', current_version: 3 }));
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });
    const a = args();

    await act(() => result.current.accept(a));

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['consent-config'] });
    expect(toast.info).toHaveBeenCalled();
    expect(a.onDone).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('stays quiet when the guardian closes the code dialog', async () => {
    vi.mocked(guardianSignOff).mockRejectedValue(httpError(428, { error: 'GUARDIAN_OTP_REQUIRED' }));
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });

    await act(() => result.current.accept(args({ isMinor: true })));

    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the error for any other failure and keeps the prompt open', async () => {
    vi.mocked(recordConsent).mockRejectedValue(httpError(422, { error: 'CONSENT_REQUIRED', message: 'Accept the terms first.' }));
    const { result } = renderHook(() => useProfileConsentAccept(), { wrapper });
    const a = args();

    await act(() => result.current.accept(a));

    expect(toast.error).toHaveBeenCalled();
    expect(a.onDone).not.toHaveBeenCalled();
    expect(result.current.isPending).toBe(false);
  });
});

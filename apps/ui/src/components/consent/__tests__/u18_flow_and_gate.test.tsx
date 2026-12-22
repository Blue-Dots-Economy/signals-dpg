import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConsentConfigDocument } from '@dpg/schemas';

// --- Mocks -----------------------------------------------------------------
//
// Everything below the components under test that talks to the network is
// mocked at the `@/lib/consent-api` boundary (one shared axios instance lives
// under it — never mock axios internals). The consent-config hook and the
// network theme are mocked because they're plain config reads the flows only
// consume.

const consentConfigState = vi.hoisted(() => ({
  config: null as unknown,
  isLoading: false,
}));
const themeState = vi.hoisted(() => ({ themeId: 'blue_dot', brand: 'standard' }));
const authState = vi.hoisted(() => ({ signOut: vi.fn() }));

vi.mock('@/lib/consent-api', () => ({
  listConsent: vi.fn(),
}));

vi.mock('@/hooks/use-consent-config', () => ({
  useConsentConfig: () => ({
    config: consentConfigState.config,
    isLoading: consentConfigState.isLoading,
  }),
}));

vi.mock('@/theme/theme-provider', () => ({
  useNetworkTheme: () => ({
    themeId: themeState.themeId,
    brand: themeState.brand,
    theme: { name: 'Blue Dot' },
  }),
}));

vi.mock('@/contexts/auth-context', () => ({
  useAuth: () => ({
    // Deliberately DIFFERENT from the signup identifiers used below: the
    // pre-auth signup flow must compare against the ward's signup identifier,
    // not a session user (there is no session yet).
    user: { email: 'session@example.com', phoneNumber: '+919111111111' },
    signOut: authState.signOut,
  }),
}));

import type { ConsentRecord } from '@dpg/schemas';
import { listConsent } from '@/lib/consent-api';
import { useConsentGate } from '@/hooks/use-consent-gate';

// --- Fixtures --------------------------------------------------------------

function contentDoc(version: number, title: string, content: string) {
  return {
    current_version: version,
    versions: [{ version, title, content, effective_from: '2024-01-01' }],
  };
}

function statementDoc(statement: string) {
  return {
    current_version: 1,
    versions: [{ version: 1, statement, effective_from: '2024-01-01' }],
  };
}

/** Consent config whose terms/privacy sit at the given current versions — the
 * only part `useConsentGate` reads. */
function gateConfig(termsVersion: number, privacyVersion: number): ConsentConfigDocument {
  return {
    documents: {
      terms: contentDoc(termsVersion, `Terms v${termsVersion}`, 'terms body'),
      privacy: contentDoc(privacyVersion, `Privacy v${privacyVersion}`, 'privacy body'),
      profile_creation: statementDoc('I agree to create a profile.'),
    },
  };
}

// Reset every piece of shared module state before EVERY test in the file, so no
// describe depends on another having run (the suite is also run file-parallel).
beforeEach(() => {
  vi.clearAllMocks();
  themeState.themeId = 'blue_dot';
  themeState.brand = 'standard';
  consentConfigState.config = null;
  consentConfigState.isLoading = false;
});

function row(category: 'platform_terms' | 'privacy', version: number): ConsentRecord {
  return { network: 'blue_dot', category, version, decision: 'given', variant: 'adult' } as ConsentRecord;
}

// --- useConsentGate --------------------------------------------------------

let gateClient: QueryClient;
function gateWrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={gateClient}>{children}</QueryClientProvider>;
}

describe('useConsentGate', () => {
  beforeEach(() => {
    gateClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it('needs every category whose CURRENT version the user has not accepted', async () => {
    consentConfigState.config = gateConfig(2, 3);
    // The ward accepted terms v1 (superseded) and privacy v3 (current).
    vi.mocked(listConsent).mockResolvedValue([row('platform_terms', 1), row('privacy', 3)]);

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.needed).toEqual(['terms']);
    expect(result.current.currentVersions).toEqual({ terms: 2, privacy: 3 });
    expect(listConsent).toHaveBeenCalledWith({ network: 'blue_dot', categories: ['platform_terms', 'privacy'], latest: true });
  });

  it('needs both categories when neither current version is on record', async () => {
    consentConfigState.config = gateConfig(1, 1);
    vi.mocked(listConsent).mockResolvedValue([]);

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.needed).toEqual(['terms', 'privacy']));
  });

  it('gates nothing once both current versions are accepted', async () => {
    consentConfigState.config = gateConfig(2, 2);
    vi.mocked(listConsent).mockResolvedValue([row('platform_terms', 1), row('platform_terms', 2), row('privacy', 2)]);

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.needed).toEqual([]);
  });

  it('gates nothing (and exposes no versions) while the consent config is unavailable', async () => {
    consentConfigState.config = null;
    consentConfigState.isLoading = true;
    vi.mocked(listConsent).mockResolvedValue([]);

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    // Fail-open on the GATE (never block on a config we couldn't read) but with
    // no derived versions to accept against.
    expect(result.current.needed).toEqual([]);
    expect(result.current.currentVersions).toBeNull();
    expect(result.current.config).toBeNull();
    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(listConsent).toHaveBeenCalled());
  });

  it('does not read consent status until a network id is known', async () => {
    consentConfigState.config = gateConfig(1, 1);
    themeState.themeId = '';
    vi.mocked(listConsent).mockResolvedValue([]);

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.needed).toEqual([]));
    expect(listConsent).not.toHaveBeenCalled();
  });

  it('refetch re-reads status so the gate clears after an acceptance', async () => {
    consentConfigState.config = gateConfig(2, 1);
    vi.mocked(listConsent).mockResolvedValue([row('platform_terms', 1), row('privacy', 1)]);

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });
    await waitFor(() => expect(result.current.needed).toEqual(['terms']));

    // The user accepts terms v2 elsewhere; the gate must clear on refetch.
    vi.mocked(listConsent).mockResolvedValue([row('platform_terms', 1), row('platform_terms', 2), row('privacy', 1)]);
    await act(async () => {
      result.current.refetch();
    });

    await waitFor(() => expect(result.current.needed).toEqual([]));
    expect(listConsent).toHaveBeenCalledTimes(2);
  });
});

import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import type { ConsentConfigDocument } from '@dpg/schemas';
import type { DotNetworkSchema } from '@/engine/types';
import { queryKeys } from '@/lib/query-keys';

// --- Mocks -----------------------------------------------------------------
//
// Everything below the components under test that talks to the network is
// mocked at the `@/lib/consent-api` boundary (one shared axios instance lives
// under it — never mock axios internals). The consent-config hook and the
// network theme are mocked because they're plain config reads the flows only
// consume; `sonner` stays REAL so toast copy is asserted in the DOM via a
// mounted <Toaster />.

const consentConfigState = vi.hoisted(() => ({
  config: null as unknown,
  isLoading: false,
}));
const themeState = vi.hoisted(() => ({ themeId: 'blue_dot', brand: 'standard' }));
const authState = vi.hoisted(() => ({ signOut: vi.fn() }));
// Props captured from the mocked guardian dialog so the tests can drive the
// callbacks exactly as the real component would.
const captured = vi.hoisted(() => ({
  otp: null as null | {
    onSubmitOtp: (otp: string) => Promise<void>;
    onOpenChange: (open: boolean) => void;
    onLogout: () => void;
  },
}));

vi.mock('@/lib/consent-api', () => ({
  getConsentStatus: vi.fn(),
  acceptProfileConsent: vi.fn(),
  issueProfileConsentOtp: vi.fn(),
  verifyProfileConsentOtp: vi.fn(),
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

vi.mock('@/components/actions/guardian-otp-dialog', () => ({
  GuardianOtpDialog: (props: {
    open: boolean;
    onSubmitOtp: (otp: string) => Promise<void>;
    onOpenChange: (open: boolean) => void;
    onLogout: () => void;
  }) => {
    captured.otp = {
      onSubmitOtp: props.onSubmitOtp,
      onOpenChange: props.onOpenChange,
      onLogout: props.onLogout,
    };
    return props.open ? <div data-testid="guardian-otp-dialog">Enter guardian code</div> : null;
  },
}));

import {
  getConsentStatus,
  acceptProfileConsent,
  issueProfileConsentOtp,
  verifyProfileConsentOtp,
} from '@/lib/consent-api';
import { useConsentGate } from '@/hooks/use-consent-gate';
import {
  useProfileConsentAccept,
  type UseProfileConsentAcceptResult,
} from '@/hooks/use-profile-consent-accept';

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

function axiosError(status: number, code?: string) {
  return Object.assign(new Error(`http ${status}`), {
    isAxiosError: true,
    response: { status, data: code ? { error: code } : {} },
  });
}

// Reset every piece of shared module state before EVERY test in the file, so no
// describe depends on another having run (the suite is also run file-parallel).
beforeEach(() => {
  vi.clearAllMocks();
  themeState.themeId = 'blue_dot';
  themeState.brand = 'standard';
  consentConfigState.config = null;
  consentConfigState.isLoading = false;
  captured.otp = null;
});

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
    vi.mocked(getConsentStatus).mockResolvedValue({ statuses: { terms: [1], privacy: [3] } });

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.needed).toEqual(['terms']);
    expect(result.current.currentVersions).toEqual({ terms: 2, privacy: 3 });
    expect(getConsentStatus).toHaveBeenCalledWith('blue_dot');
  });

  it('needs both categories when neither current version is on record', async () => {
    consentConfigState.config = gateConfig(1, 1);
    vi.mocked(getConsentStatus).mockResolvedValue({ statuses: { terms: [], privacy: [] } });

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.needed).toEqual(['terms', 'privacy']));
  });

  it('gates nothing once both current versions are accepted', async () => {
    consentConfigState.config = gateConfig(2, 2);
    vi.mocked(getConsentStatus).mockResolvedValue({ statuses: { terms: [1, 2], privacy: [2] } });

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.needed).toEqual([]);
  });

  it('gates nothing (and exposes no versions) while the consent config is unavailable', async () => {
    consentConfigState.config = null;
    consentConfigState.isLoading = true;
    vi.mocked(getConsentStatus).mockResolvedValue({ statuses: { terms: [], privacy: [] } });

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    // Fail-open on the GATE (never block on a config we couldn't read) but with
    // no derived versions to accept against.
    expect(result.current.needed).toEqual([]);
    expect(result.current.currentVersions).toBeNull();
    expect(result.current.config).toBeNull();
    expect(result.current.isLoading).toBe(true);
    await waitFor(() => expect(getConsentStatus).toHaveBeenCalled());
  });

  it('does not read consent status until a network id is known', async () => {
    consentConfigState.config = gateConfig(1, 1);
    themeState.themeId = '';
    vi.mocked(getConsentStatus).mockResolvedValue({ statuses: { terms: [], privacy: [] } });

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });

    await waitFor(() => expect(result.current.needed).toEqual([]));
    expect(getConsentStatus).not.toHaveBeenCalled();
  });

  it('refetch re-reads status so the gate clears after an acceptance', async () => {
    consentConfigState.config = gateConfig(2, 1);
    vi.mocked(getConsentStatus).mockResolvedValue({ statuses: { terms: [1], privacy: [1] } });

    const { result } = renderHook(() => useConsentGate(), { wrapper: gateWrapper });
    await waitFor(() => expect(result.current.needed).toEqual(['terms']));

    // The user accepts terms v2 elsewhere; the gate must clear on refetch.
    vi.mocked(getConsentStatus).mockResolvedValue({ statuses: { terms: [1, 2], privacy: [1] } });
    await act(async () => {
      result.current.refetch();
    });

    await waitFor(() => expect(result.current.needed).toEqual([]));
    expect(getConsentStatus).toHaveBeenCalledTimes(2);
  });
});

// --- useProfileConsentAccept ----------------------------------------------

const network = 'blue_dot';
// Raw network config as cached by useNetworkConfig: `guardian_consent_required`
// is a plain domain field the hook reads straight from the cache.
const rawNetworkConfig = {
  id: 'blue_dot',
  domains: [
    { id: 'seeker', guardian_consent_required: true },
    { id: 'browse', guardian_consent_required: false },
  ],
} as unknown as DotNetworkSchema;

let acceptClient: QueryClient;
function acceptWrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={acceptClient}>{children}</QueryClientProvider>;
}

let hookResult: UseProfileConsentAcceptResult;
/** Mounts the hook AND its `dialogs` node (renderHook alone never renders it),
 * plus a real sonner Toaster so toast copy is observable in the DOM. */
function AcceptHarness() {
  hookResult = useProfileConsentAccept();
  return (
    <>
      <Toaster />
      {hookResult.dialogs}
    </>
  );
}

function minorArgs(itemId: string, domain = 'seeker', extra: Record<string, unknown> = {}) {
  return {
    network,
    brand: null,
    item: { item_id: itemId, item_domain: domain, item_type: 'profile_1.0' },
    version: 1,
    isMinor: true,
    onDone: vi.fn(),
    ...extra,
  };
}

describe('useProfileConsentAccept — gating and failure branches', () => {
  beforeEach(() => {
    acceptClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    acceptClient.setQueryData(queryKeys.networkConfig(network), rawNetworkConfig);
  });

  it('a minor on an UNGATED domain self-accepts and is told the profile is live', async () => {
    vi.mocked(acceptProfileConsent).mockResolvedValue({ recorded: 1 });
    const onDone = vi.fn();
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-ungated', 'browse', { onDone }));
    });

    expect(issueProfileConsentOtp).not.toHaveBeenCalled();
    expect(acceptProfileConsent).toHaveBeenCalledWith(
      expect.objectContaining({ item_id: 'p-ungated', item_domain: 'browse', version: 1 }),
    );
    // draft → live promotion (#464): the consented id is seeded into the cache
    // and the user is told, once.
    expect(acceptClient.getQueryData(queryKeys.profileConsent(network))).toEqual(
      new Set(['p-ungated']),
    );
    expect(await screen.findByText('Consent recorded — your profile is now live')).toBeInTheDocument();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(hookResult.guardianActive).toBe(false);
  });

  it('fails CLOSED when the network config is not cached: a minor never self-accepts', async () => {
    acceptClient.removeQueries({ queryKey: queryKeys.networkConfig(network) });
    vi.mocked(issueProfileConsentOtp).mockResolvedValue({ otpSent: true });
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-noconfig'));
    });

    expect(acceptProfileConsent).not.toHaveBeenCalled();
    expect(issueProfileConsentOtp).toHaveBeenCalledWith(
      expect.objectContaining({ item_id: 'p-noconfig' }),
    );
    expect(await screen.findByTestId('guardian-otp-dialog')).toBeInTheDocument();
  });

  it('surfaces an unavailable message (not silence) when the server sends no code', async () => {
    vi.mocked(issueProfileConsentOtp).mockResolvedValue({ otpSent: false });
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-nosend'));
    });

    expect(await screen.findByText(/isn't available on this instance right now/i)).toBeInTheDocument();
    // Nothing opened, so the user isn't stuck behind an empty dialog.
    expect(screen.queryByTestId('guardian-otp-dialog')).not.toBeInTheDocument();
    expect(hookResult.guardianActive).toBe(false);
  });

  it('tells the ward to retry later when guardian OTP issuing is rate limited (429)', async () => {
    vi.mocked(issueProfileConsentOtp).mockRejectedValue(axiosError(429));
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-429'));
    });

    expect(await screen.findByText(/too many attempts/i)).toBeInTheDocument();
    expect(screen.queryByTestId('guardian-otp-dialog')).not.toBeInTheDocument();
    expect(acceptProfileConsent).not.toHaveBeenCalled();
  });

  it('reports an unconfigured instance when guardian OTP issuing returns 503', async () => {
    vi.mocked(issueProfileConsentOtp).mockRejectedValue(axiosError(503, 'NO_OTP_PROVIDER'));
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-503'));
    });

    expect(await screen.findByText(/isn't available on this instance right now/i)).toBeInTheDocument();
    expect(screen.queryByTestId('guardian-otp-dialog')).not.toBeInTheDocument();
  });

  it('says the server failed (not a generic or raw message) for an unexpected issuing failure', async () => {
    vi.mocked(issueProfileConsentOtp).mockRejectedValue(axiosError(500));
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-500'));
    });

    expect(await screen.findByText(/something went wrong on our side/i)).toBeInTheDocument();
    expect(screen.queryByTestId('guardian-otp-dialog')).not.toBeInTheDocument();
  });

  it('a failed adult self-accept errors without recording consent or finishing', async () => {
    vi.mocked(acceptProfileConsent).mockRejectedValue(axiosError(500));
    const onDone = vi.fn();
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept({
        network,
        brand: null,
        item: { item_id: 'p-adult-fail', item_domain: 'seeker', item_type: 'profile_1.0' },
        version: 1,
        isMinor: false,
        onDone,
      });
    });

    expect(await screen.findByText(/something went wrong on our side/i)).toBeInTheDocument();
    // The caller keeps its own prompt open to retry: no onDone, no cache seed.
    expect(onDone).not.toHaveBeenCalled();
    expect(acceptClient.getQueryData(queryKeys.profileConsent(network))).toBeUndefined();
    expect(hookResult.isPending).toBe(false);
  });

  it('tells the owner to verify their own contact when they have none (409 OWNER_CONTACT_UNVERIFIED)', async () => {
    vi.mocked(issueProfileConsentOtp).mockRejectedValue(axiosError(409, 'OWNER_CONTACT_UNVERIFIED'));
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-nocontact'));
    });

    expect(
      await screen.findByText(/need a verified phone number or email on your account/i),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('guardian-otp-dialog')).not.toBeInTheDocument();
    expect(acceptProfileConsent).not.toHaveBeenCalled();
    expect(hookResult.guardianActive).toBe(false);
  });

  it('tells an owner with no adult age on record to add it (409 GUARDIAN_MUST_BE_ADULT)', async () => {
    vi.mocked(issueProfileConsentOtp).mockRejectedValue(axiosError(409, 'GUARDIAN_MUST_BE_ADULT'));
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-noage'));
    });

    expect(await screen.findByText(/only an adult can confirm for a child/i)).toBeInTheDocument();
    expect(acceptProfileConsent).not.toHaveBeenCalled();
  });

  it('dismissing the guardian OTP dialog releases the guardian lock', async () => {
    vi.mocked(issueProfileConsentOtp).mockResolvedValue({ otpSent: true });
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-dismiss'));
    });
    expect(await screen.findByTestId('guardian-otp-dialog')).toBeInTheDocument();
    expect(hookResult.guardianActive).toBe(true);

    await act(async () => {
      captured.otp!.onOpenChange(false);
    });

    expect(screen.queryByTestId('guardian-otp-dialog')).not.toBeInTheDocument();
    expect(hookResult.guardianActive).toBe(false);
    expect(verifyProfileConsentOtp).not.toHaveBeenCalled();
  });

  it('an invalid guardian code keeps the dialog open and records nothing', async () => {
    vi.mocked(issueProfileConsentOtp).mockResolvedValue({ otpSent: true });
    vi.mocked(verifyProfileConsentOtp).mockRejectedValue(axiosError(400, 'INVALID_OTP'));
    const onDone = vi.fn();
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-badotp', 'seeker', { onDone }));
    });
    expect(await screen.findByTestId('guardian-otp-dialog')).toBeInTheDocument();

    // The hook must NOT swallow the error — the dialog shows its own inline
    // error and stays open for a retry.
    await expect(
      act(async () => {
        await captured.otp!.onSubmitOtp('000000');
      }),
    ).rejects.toThrow();

    expect(screen.getByTestId('guardian-otp-dialog')).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    expect(acceptClient.getQueryData(queryKeys.profileConsent(network))).toBeUndefined();
  });

  it("says the child's profile is live once the guardian's code is accepted", async () => {
    vi.mocked(issueProfileConsentOtp).mockResolvedValue({ otpSent: true });
    vi.mocked(verifyProfileConsentOtp).mockResolvedValue({ verified: true, promoted: true });
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-child-ok'));
    });
    await act(async () => {
      await captured.otp!.onSubmitOtp('123456');
    });

    expect(
      await screen.findByText("Consent recorded — your child's profile is now live"),
    ).toBeInTheDocument();
  });

  it('logging out from the guardian dialog signs the ward out', async () => {
    vi.mocked(issueProfileConsentOtp).mockResolvedValue({ otpSent: true });
    render(<AcceptHarness />, { wrapper: acceptWrapper });

    await act(async () => {
      await hookResult.accept(minorArgs('p-logout'));
    });
    expect(await screen.findByTestId('guardian-otp-dialog')).toBeInTheDocument();

    act(() => {
      captured.otp!.onLogout();
    });

    expect(authState.signOut).toHaveBeenCalledTimes(1);
  });
});


import { describe, it, expect, vi, beforeEach } from 'vitest';

const getAccountAge = vi.fn();
const resolveHeldDomains = vi.fn();
const fetchNetworkConfig = vi.fn();
const loadOutstandingConsent = vi.fn();
vi.mock('@/lib/account-api', () => ({ getAccountAge: (...a: unknown[]) => getAccountAge(...a) }));
vi.mock('@/lib/domain-gate', () => ({ resolveHeldDomains: (...a: unknown[]) => resolveHeldDomains(...a) }));
vi.mock('@/lib/network-api', () => ({ fetchNetworkConfig: (...a: unknown[]) => fetchNetworkConfig(...a) }));
vi.mock('@/lib/consent-gate', () => ({ loadOutstandingConsent: (...a: unknown[]) => loadOutstandingConsent(...a) }));

const { needsAccountAge, outstandingAccountConsent } = await import('../post-login-gates');

const NETWORK = { id: 'blue_dot', domains: [{ id: 'seeker', guardian_consent_required: true }, { id: 'provider' }] };

beforeEach(() => {
  vi.clearAllMocks();
  fetchNetworkConfig.mockResolvedValue(NETWORK);
});

describe('needsAccountAge', () => {
  it('is false once an age is known', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: true, isMinor: false });
    expect(await needsAccountAge('acc-1', 'blue_dot', ['seeker'])).toBe(false);
    expect(getAccountAge).toHaveBeenCalledWith('acc-1');
  });

  it('is true for an unknown age with a profile on a guardian-gated domain', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: false, isMinor: false });
    expect(await needsAccountAge('acc-1', 'blue_dot', ['seeker'])).toBe(true);
  });

  it('is false with no profile, or only ungated ones', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: false, isMinor: false });
    resolveHeldDomains.mockResolvedValue([]);
    expect(await needsAccountAge('acc-1', 'blue_dot', null)).toBe(false);
    expect(resolveHeldDomains).toHaveBeenCalledWith('blue_dot');
    expect(await needsAccountAge('acc-1', 'blue_dot', ['provider'])).toBe(false);
  });

  it('fails open when a lookup errors', async () => {
    getAccountAge.mockRejectedValue(new Error('down'));
    expect(await needsAccountAge('acc-1', 'blue_dot', ['seeker'])).toBe(false);
  });
});

describe('outstandingAccountConsent', () => {
  it('passes through what is owed', async () => {
    loadOutstandingConsent.mockResolvedValue({ variant: 'adult' });
    expect(await outstandingAccountConsent('blue_dot', 'acme')).toEqual({ variant: 'adult' });
    expect(loadOutstandingConsent).toHaveBeenCalledWith('blue_dot', 'acme');
  });

  it('fails open to null', async () => {
    loadOutstandingConsent.mockRejectedValue(new Error('down'));
    expect(await outstandingAccountConsent('blue_dot', null)).toBeNull();
  });
});

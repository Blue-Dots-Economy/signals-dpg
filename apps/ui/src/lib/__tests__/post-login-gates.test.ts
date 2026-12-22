import { describe, it, expect, vi, beforeEach } from 'vitest';

const getAccountAge = vi.fn();
const resolveHeldDomains = vi.fn();
const fetchNetworkConfig = vi.fn();
const loadOutstandingConsent = vi.fn();
vi.mock('@/lib/account-api', () => ({ getAccountAge: (...a: unknown[]) => getAccountAge(...a) }));
vi.mock('@/lib/domain-gate', () => ({ resolveHeldDomains: (...a: unknown[]) => resolveHeldDomains(...a) }));
vi.mock('@/lib/network-api', () => ({ fetchNetworkConfig: (...a: unknown[]) => fetchNetworkConfig(...a) }));
vi.mock('@/lib/consent-gate', () => ({ loadOutstandingConsent: (...a: unknown[]) => loadOutstandingConsent(...a) }));

const { needsAccountAge, loadAccountGate } = await import('../post-login-gates');

const NETWORK = { id: 'blue_dot', domains: [{ id: 'seeker', guardian_consent_required: true }, { id: 'provider' }] };

beforeEach(() => {
  vi.clearAllMocks();
  fetchNetworkConfig.mockResolvedValue(NETWORK);
  resolveHeldDomains.mockResolvedValue(['seeker']);
  loadOutstandingConsent.mockResolvedValue(null);
});

describe('needsAccountAge', () => {
  it('is false once an age is known', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: true, isMinor: false });
    expect(await needsAccountAge('acc-1', 'blue_dot')).toBe(false);
    expect(getAccountAge).toHaveBeenCalledWith('acc-1');
  });

  it('is true for an unknown age with a profile on a guardian-gated domain', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: false, isMinor: false });
    expect(await needsAccountAge('acc-1', 'blue_dot')).toBe(true);
    expect(resolveHeldDomains).toHaveBeenCalledWith('blue_dot');
  });

  it('is false with no profile, or only ungated ones', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: false, isMinor: false });
    resolveHeldDomains.mockResolvedValueOnce([]);
    expect(await needsAccountAge('acc-1', 'blue_dot')).toBe(false);
    resolveHeldDomains.mockResolvedValueOnce(['provider']);
    expect(await needsAccountAge('acc-1', 'blue_dot')).toBe(false);
  });
});

describe('loadAccountGate', () => {
  it('asks the age first, before any terms', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: false, isMinor: false });
    loadOutstandingConsent.mockResolvedValue({ variant: 'adult' });
    expect(await loadAccountGate('acc-1', 'blue_dot', null)).toEqual({ kind: 'age' });
    expect(loadOutstandingConsent).not.toHaveBeenCalled();
  });

  it('then the terms and privacy still owed', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: true, isMinor: false });
    loadOutstandingConsent.mockResolvedValue({ variant: 'adult' });
    expect(await loadAccountGate('acc-1', 'blue_dot', 'acme')).toEqual({
      kind: 'consent',
      outstanding: { variant: 'adult' },
    });
    expect(loadOutstandingConsent).toHaveBeenCalledWith('blue_dot', 'acme');
  });

  it('is clear when nothing is owed', async () => {
    getAccountAge.mockResolvedValue({ ageKnown: true, isMinor: false });
    expect(await loadAccountGate('acc-1', 'blue_dot', null)).toEqual({ kind: 'clear' });
  });

  it('fails closed: a failed read rejects, it never reads as clear', async () => {
    getAccountAge.mockRejectedValueOnce(new Error('down'));
    await expect(loadAccountGate('acc-1', 'blue_dot', null)).rejects.toThrow('down');
    getAccountAge.mockResolvedValue({ ageKnown: true, isMinor: false });
    loadOutstandingConsent.mockRejectedValueOnce(new Error('down'));
    await expect(loadAccountGate('acc-1', 'blue_dot', null)).rejects.toThrow('down');
  });
});

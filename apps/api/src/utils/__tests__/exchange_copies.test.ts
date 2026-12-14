import { describe, it, expect, vi, beforeEach } from 'vitest';

const { config, getNetworkConfigs, served } = vi.hoisted(() => ({
  config: { exchange_network_id: undefined as string | undefined },
  getNetworkConfigs: vi.fn(),
  served: new Set<string>(),
}));

vi.mock('@/config', () => ({ signalsSearchConfig: config }));
vi.mock('@/network_configs', () => ({ getNetworkConfigs: () => getNetworkConfigs() }));
// SERVED_DOMAINS, as the write routes check it.
vi.mock('@/utils/served_domain_guard', () => ({
  isServedDomainBinding: (network: string, domain: string) => served.has(`${network}/${domain}`),
}));

import { exchangeCopiesFor, exchangeCopyFetchFor, exchangeOnlyDomains, isExchangeOnlyDomain } from '../exchange_copies';
import { isServedDomainBinding } from '@/utils/served_domain_guard';

describe('isExchangeOnlyDomain and exchangeOnlyDomains (R1.8 R8-1)', () => {
  beforeEach(() => {
    config.exchange_network_id = 'blue_dot';
    served.clear();
    served.add('blue_dot/seeker');
    getNetworkConfigs.mockResolvedValue([
      { id: 'blue_dot', domains: [{ id: 'seeker' }, { id: 'provider' }] },
      { id: 'purple_dot', domains: [{ id: 'mentor' }] },
    ]);
  });

  it('is true for an unserved domain of the exchange network', async () => {
    expect(await isExchangeOnlyDomain('blue_dot', 'provider')).toBe(true);
    expect(await exchangeOnlyDomains()).toEqual(['provider']);
  });

  it('is false for a served domain', async () => {
    expect(await isExchangeOnlyDomain('blue_dot', 'seeker')).toBe(false);
  });

  it('is false for another network, a domain the network lacks, or without EXCHANGE_NETWORK_ID', async () => {
    expect(await isExchangeOnlyDomain('purple_dot', 'mentor')).toBe(false);
    expect(await isExchangeOnlyDomain('blue_dot', 'student')).toBe(false);
    config.exchange_network_id = undefined;
    expect(await isExchangeOnlyDomain('blue_dot', 'provider')).toBe(false);
    expect(await exchangeOnlyDomains()).toEqual([]);
  });

  it('leaves the served check that writes use unchanged: an exchange-only domain is still not served (R8-3)', async () => {
    expect(await isExchangeOnlyDomain('blue_dot', 'provider')).toBe(true);
    expect(isServedDomainBinding('blue_dot', 'provider')).toBe(false);
  });
});

describe('exchangeCopiesFor', () => {
  beforeEach(() => {
    getNetworkConfigs.mockClear();
    config.exchange_network_id = undefined;
    getNetworkConfigs.mockResolvedValue([
      { id: 'blue_dot', domains: [{ id: 'provider' }] },
      { id: 'purple_dot', domains: [{ id: 'seeker' }] },
    ]);
  });

  it('is off when EXCHANGE_NETWORK_ID is unset: the fallback stays local only', async () => {
    expect(await exchangeCopiesFor('blue_dot')).toBeUndefined();
    expect(getNetworkConfigs).not.toHaveBeenCalled();
  });

  it('includes copies when the browsed network is the exchange network', async () => {
    config.exchange_network_id = 'blue_dot';
    expect(await exchangeCopiesFor('blue_dot')).toEqual({ configured_networks: ['blue_dot', 'purple_dot'] });
    expect(await exchangeCopiesFor('blue_dot', { only: true })).toEqual({
      configured_networks: ['blue_dot', 'purple_dot'],
      only: true,
    });
  });

  it('is off for another network', async () => {
    config.exchange_network_id = 'blue_dot';
    expect(await exchangeCopiesFor('purple_dot')).toBeUndefined();
  });

  it('is off when no network is configured', async () => {
    config.exchange_network_id = 'blue_dot';
    getNetworkConfigs.mockResolvedValue([]);
    expect(await exchangeCopiesFor('blue_dot')).toBeUndefined();
  });
});

describe('exchangeCopyFetchFor (R1.5 T22)', () => {
  beforeEach(() => {
    config.exchange_network_id = undefined;
    getNetworkConfigs.mockResolvedValue([
      { id: 'blue_dot', domains: [{ id: 'provider' }] },
      { id: 'purple_dot', domains: [{ id: 'seeker' }] },
    ]);
  });

  it('is off when EXCHANGE_NETWORK_ID is unset', async () => {
    expect(await exchangeCopyFetchFor('exchange-a.local', 'provider')).toBeUndefined();
  });

  it('reads one exchange\'s copies by its id, in a domain the exchange network serves', async () => {
    config.exchange_network_id = 'blue_dot';
    expect(await exchangeCopyFetchFor('exchange-a.local', 'provider')).toEqual({
      configured_networks: ['blue_dot', 'purple_dot'],
      only: true,
    });
  });

  it('is off for a configured network or a domain the exchange network does not serve', async () => {
    config.exchange_network_id = 'blue_dot';
    expect(await exchangeCopyFetchFor('blue_dot', 'provider')).toBeUndefined();
    expect(await exchangeCopyFetchFor('exchange-a.local', 'seeker')).toBeUndefined();
  });
});

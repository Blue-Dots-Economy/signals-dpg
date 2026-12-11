import { describe, it, expect, vi, beforeEach } from 'vitest';

const { config, getNetworkConfigs } = vi.hoisted(() => ({
  config: { exchange_network_id: undefined as string | undefined },
  getNetworkConfigs: vi.fn(),
}));

vi.mock('@/config', () => ({ signalsSearchConfig: config }));
vi.mock('@/network_configs', () => ({ getNetworkConfigs: () => getNetworkConfigs() }));

import { exchangeCopiesFor, exchangeCopyFetchFor } from '../exchange_copies';

describe('exchangeCopiesFor', () => {
  beforeEach(() => {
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

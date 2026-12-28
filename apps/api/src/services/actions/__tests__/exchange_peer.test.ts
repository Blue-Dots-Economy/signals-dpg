import { describe, it, expect, beforeEach, vi } from 'vitest';

const { searchConfig, interaction } = vi.hoisted(() => ({
  searchConfig: { exchange_network_id: 'blue_dot' as string | undefined },
  interaction: vi.fn(() => ({ reveals_pii_on_status: ['accepted'] })),
}));

vi.mock('@/config', () => ({ signalsSearchConfig: searchConfig }));

const CONFIG = {
  id: 'blue_dot',
  domains: [],
  actions: { apply: { interactions: [{ from_network: 'yellow_dot', to_network: 'blue_dot' }] } },
};
vi.mock('@/network_configs', () => ({
  getNetworkConfigs: vi.fn(async () => [CONFIG]),
  getNetworkConfigById: vi.fn(async () => CONFIG),
}));
vi.mock('@dpg/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/schemas')>()),
  getActionInteraction: interaction,
}));

import { copyRowInteraction, exchangePeerOf } from '../exchange_peer';

describe('exchangePeerOf', () => {
  beforeEach(() => {
    searchConfig.exchange_network_id = 'blue_dot';
  });

  it('names the holding exchange on a copy row: the target network is not a configured network', async () => {
    expect(
      await exchangePeerOf({ source_item_network: 'blue_dot', target_item_network: 'exchange-b.local' }),
    ).toBe('exchange-b.local');
  });

  it('names the requesting exchange on a request this exchange holds: the source network is not named by its config', async () => {
    expect(
      await exchangePeerOf({ source_item_network: 'exchange-a.local', target_item_network: 'blue_dot' }),
    ).toBe('exchange-a.local');
  });

  it('is null for a local row and for a network the config names', async () => {
    expect(await exchangePeerOf({ source_item_network: 'blue_dot', target_item_network: 'blue_dot' })).toBeNull();
    expect(await exchangePeerOf({ source_item_network: 'yellow_dot', target_item_network: 'blue_dot' })).toBeNull();
  });

  it('is null when this instance is not on an exchange', async () => {
    searchConfig.exchange_network_id = undefined;
    expect(
      await exchangePeerOf({ source_item_network: 'exchange-a.local', target_item_network: 'blue_dot' }),
    ).toBeNull();
  });
});

describe('copyRowInteraction', () => {
  const row = {
    action_type: 'apply',
    source_item_network: 'blue_dot',
    source_item_domain: 'seeker',
    source_item_type: 'profile_1.0',
    target_item_network: 'exchange-b.local',
    target_item_domain: 'provider',
    target_item_type: 'job_posting_1.0',
  };

  it('looks the interaction up on this exchange\'s network, the holding exchange standing for its side', async () => {
    searchConfig.exchange_network_id = 'blue_dot';
    const result = await copyRowInteraction(row as never);
    expect(result.reveals_pii_on_status).toEqual(['accepted']);
    expect(interaction).toHaveBeenCalledWith(
      CONFIG,
      {
        actionType: 'apply',
        fromNetwork: 'blue_dot',
        fromDomain: 'seeker',
        fromItemType: 'profile_1.0',
        toNetwork: 'exchange-b.local',
        toDomain: 'provider',
        toItemType: 'job_posting_1.0',
      },
      { foreignNetworksAsLocal: true },
    );
  });
});

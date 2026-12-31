import { configNamesNetwork, getActionInteraction } from '@dpg/schemas';
import type { item_actions } from '@dpg/database';
import { signalsSearchConfig } from '@/config';
import { getNetworkConfigById, getNetworkConfigs } from '@/network_configs';

export type ActionRow = typeof item_actions.$inferSelect;
export type Interaction = ReturnType<typeof getActionInteraction>;

/**
 * The other exchange's id when an action row has its other side on another
 * exchange, else null (C118). On the acting exchange the copy row's target
 * network is the holding exchange's id, which no configured network carries;
 * on the holding exchange the source network is one its config does not name.
 */
export async function exchangePeerOf(row: {
  source_item_network: string;
  target_item_network: string;
}): Promise<string | null> {
  if (!signalsSearchConfig.exchange_network_id) return null;
  const configs = await getNetworkConfigs();
  const holding = configs.find((config) => config.id === row.target_item_network);
  if (!holding) return row.target_item_network;
  return configNamesNetwork(holding, row.source_item_network) ? null : row.source_item_network;
}

/**
 * The interaction that governs a copy row: declared on this exchange's own
 * network, with the holding exchange's id standing for its side (as at perform).
 */
export async function copyRowInteraction(row: ActionRow): Promise<Interaction> {
  const exchangeNetwork = signalsSearchConfig.exchange_network_id;
  if (!exchangeNetwork) throw new Error('EXCHANGE_NETWORK_ID is not set');
  return getActionInteraction(
    await getNetworkConfigById(exchangeNetwork),
    {
      actionType: row.action_type,
      fromNetwork: row.source_item_network,
      fromDomain: row.source_item_domain,
      fromItemType: row.source_item_type,
      toNetwork: row.target_item_network,
      toDomain: row.target_item_domain,
      toItemType: row.target_item_type,
    },
    { foreignNetworksAsLocal: true },
  );
}

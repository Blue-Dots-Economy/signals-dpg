import type { InteractionLookupOptions } from '@dpg/schemas';
import { signalsSearchConfig } from '@/config';

/** Whether this instance takes actions between Blue Dots exchanges. */
export function exchangeActionsOn(): boolean {
  return Boolean(signalsSearchConfig.exchange_network_id) && signalsSearchConfig.exchange_actions_enabled;
}

/**
 * Interaction lookup for an action already stored here. A side named by
 * another exchange's id uses this network's own interaction, so the network
 * config needs no entry per exchange: the agreement in the registry, checked
 * by the Exchange Adapter when the action arrived, is what admitted it.
 */
export function storedActionLookup(): InteractionLookupOptions {
  return { foreignNetworksAsLocal: exchangeActionsOn() };
}

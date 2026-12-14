import { signalsSearchConfig } from '@/config';
import { getNetworkConfigs } from '@/network_configs';
import type { ItemFetchFilters } from '@/utils/item_fetch_runtime';
import { isServedDomainBinding } from '@/utils/served_domain_guard';

/**
 * The `exchange_copies` filter for the native fallback of discover and
 * markers: set only when EXCHANGE_NETWORK_ID is set and is the browsed
 * network, so a deployment without the exchange layer stays local only.
 * Copies are another exchange's records stored by signals-search under that
 * exchange's id (R1.3 T2), returned as stored (R1.3 T5).
 */
export async function exchangeCopiesFor(
  network: string,
  options: { only?: boolean } = {}
): Promise<ItemFetchFilters['exchange_copies']> {
  const exchangeNetwork = signalsSearchConfig.exchange_network_id;
  if (!exchangeNetwork || exchangeNetwork !== network) return undefined;
  const configured = (await getNetworkConfigs()).map((config) => config.id);
  if (configured.length === 0) return undefined;
  return { configured_networks: configured, ...(options.only ? { only: true } : {}) };
}

/**
 * The `exchange_copies` filter for fetching a copy by its own key (R1.5 T22):
 * `network` is the id of the exchange that holds it (its stored item_network).
 * Set only when EXCHANGE_NETWORK_ID is set, `network` is not a configured
 * network, and `domain` is served by the exchange network; otherwise undefined,
 * and the request stays an unserved network.
 */
export async function exchangeCopyFetchFor(
  network: string,
  domain: string
): Promise<ItemFetchFilters['exchange_copies']> {
  const exchangeNetwork = signalsSearchConfig.exchange_network_id;
  if (!exchangeNetwork) return undefined;
  const configs = await getNetworkConfigs();
  const configured = configs.map((config) => config.id);
  if (configured.includes(network)) return undefined;
  const exchangeConfig = configs.find((config) => config.id === exchangeNetwork);
  if (!exchangeConfig?.domains.some((d) => d.id === domain)) return undefined;
  return { configured_networks: configured, only: true };
}

/**
 * Whether `network/domain` is an exchange-only domain on this instance (R1.8
 * R8-1): a domain of the exchange network (EXCHANGE_NETWORK_ID) that this
 * instance does not serve (SERVED_DOMAINS). Its records are copies from other
 * exchanges only: browsable read-only, never created or acted on here. Writes
 * keep `isServedDomainBinding`, which stays false for such a domain.
 */
export async function isExchangeOnlyDomain(network: string, domain: string): Promise<boolean> {
  const exchangeNetwork = signalsSearchConfig.exchange_network_id;
  if (!exchangeNetwork || exchangeNetwork !== network) return false;
  if (isServedDomainBinding(network, domain)) return false;
  const config = (await getNetworkConfigs()).find((c) => c.id === network);
  return Boolean(config?.domains.some((d) => d.id === domain));
}

/** The exchange-only domains of the exchange network (R1.8 R8-6), for the web app. */
export async function exchangeOnlyDomains(): Promise<string[]> {
  const exchangeNetwork = signalsSearchConfig.exchange_network_id;
  if (!exchangeNetwork) return [];
  const config = (await getNetworkConfigs()).find((c) => c.id === exchangeNetwork);
  return (config?.domains ?? [])
    .map((d) => d.id)
    .filter((domain) => !isServedDomainBinding(exchangeNetwork, domain));
}

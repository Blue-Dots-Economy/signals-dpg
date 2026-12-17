import { loadFeatureConfig } from '@dpg/config';
import type { EnabledVerificationSettings, FeatureConfig, NetworkConfigDocument } from '@dpg/schemas';
import { apiConfig, verificationConfig } from '@/config';
import { getNetworkConfigs } from '@/network_configs';

let featureConfigPromise: Promise<FeatureConfig | null> | null = null;

function schemaPropertyNames(schema: unknown): string[] {
  if (typeof schema !== 'object' || schema === null || !('properties' in schema)) return [];
  const properties = schema.properties;
  return typeof properties === 'object' && properties !== null ? Object.keys(properties) : [];
}

function servedNetwork(networks: NetworkConfigDocument[]): NetworkConfigDocument | undefined {
  return networks.find((n) => apiConfig.served_domains.some((b) => b.network === n.id));
}

/**
 * Checks `config.json` against the served network: every domain exists, every
 * verification field is a property of one of the domain's item schemas, and the
 * hash key is set when verification is on anywhere.
 *
 * @throws Error naming the first problem found.
 */
export function assertFeatureConfigValid(
  config: FeatureConfig,
  networks: NetworkConfigDocument[],
  secrets: { hashKey: string | undefined; didHost: string | undefined }
): void {
  const network = servedNetwork(networks);
  if (!network) throw new Error('config.json: no served network to check it against');
  let anyEnabled = false;
  for (const [domainId, domainConfig] of Object.entries(config.domains)) {
    const domain = network.domains.find((d) => d.id === domainId);
    if (!domain) throw new Error(`config.json: domain "${domainId}" is not in network "${network.id}"`);
    const verification = domainConfig.verification;
    if (!verification?.enabled) continue;
    anyEnabled = true;
    const known = new Set(Object.values(domain.item_schemas).flatMap((schema) => schemaPropertyNames(schema)));
    for (const field of [...verification.fields.required, ...verification.fields.optional]) {
      if (!known.has(field)) throw new Error(`config.json: verification field "${field}" is not in the "${domainId}" schema`);
    }
  }
  if (!anyEnabled) return;
  if (!secrets.hashKey) throw new Error('config.json turns verification on, but VERIFICATION_HASH_KEY is not set');
  if (!secrets.didHost) throw new Error('config.json turns verification on, but VERIFICATION_DID_HOST is not set');
}

async function loadAndCheck(): Promise<FeatureConfig | null> {
  const networks = await getNetworkConfigs();
  const config = await loadFeatureConfig(
    apiConfig.network_config_source === 'local'
      ? { source: 'local', networkLocalFile: apiConfig.network_config_local_file }
      : { source: 'remote', networkSourceUrl: servedNetwork(networks)?.source_url }
  );
  if (config) assertFeatureConfigValid(config, networks, {
    hashKey: verificationConfig.hash_key,
    didHost: verificationConfig.did_host,
  });
  return config;
}

/** The checked `config.json`, or `null` when there is none. Loaded once per process. */
export function getFeatureConfig(): Promise<FeatureConfig | null> {
  if (!featureConfigPromise) {
    const pending = loadAndCheck();
    pending.catch(() => {
      if (featureConfigPromise === pending) featureConfigPromise = null;
    });
    featureConfigPromise = pending;
  }
  return featureConfigPromise;
}

/** Verification settings for one domain, or `null` when verification is off there. */
export async function getVerificationSettings(network: string, domain: string): Promise<EnabledVerificationSettings | null> {
  const isServed = apiConfig.served_domains.some((b) => b.network === network && b.domain === domain);
  if (!isServed) return null;
  const verification = (await getFeatureConfig())?.domains[domain]?.verification;
  return verification?.enabled ? verification : null;
}

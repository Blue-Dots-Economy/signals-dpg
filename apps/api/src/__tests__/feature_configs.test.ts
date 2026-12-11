import { describe, expect, it, vi } from 'vitest';
import type { FeatureConfig, NetworkConfigDocument } from '@dpg/schemas';

vi.mock('@/config', () => ({
  apiConfig: {
    served_domains: [{ network: 'blue_dot', domain: 'seeker' }],
    network_config_source: 'local',
    network_config_local_file: 'network.json',
  },
  verificationConfig: { hash_key: 'a2V5', did_host: 'rc.example.org' },
}));
vi.mock('@/network_configs', () => ({ getNetworkConfigs: vi.fn() }));
vi.mock('@dpg/config', () => ({ loadFeatureConfig: vi.fn() }));

const { assertFeatureConfigValid, getFeatureConfig, getVerificationSettings } = await import('../feature_configs.js');
const { loadFeatureConfig } = await import('@dpg/config');
const { getNetworkConfigs } = await import('@/network_configs');

const network = {
  id: 'blue_dot',
  domains: [{ id: 'seeker', item_schemas: { 'profile_1.0': { properties: { name: {}, phone: {}, email: {} } } } }],
} as unknown as NetworkConfigDocument;

const config = (required: string[], optional: string[] = [], domain = 'seeker'): FeatureConfig => ({
  domains: {
    [domain]: {
      verification: { enabled: true, level: 'verification', bulk_upload_confirmation: 'mandatory', fields: { required, optional } },
    },
  },
});

const secrets = { hashKey: 'a2V5', didHost: 'rc.example.org' };

describe('assertFeatureConfigValid', () => {
  it('accepts fields that exist in the domain schema', () => {
    expect(() => assertFeatureConfigValid(config(['name', 'phone'], ['email']), [network], secrets)).not.toThrow();
  });

  it('refuses a domain the network does not have', () => {
    expect(() => assertFeatureConfigValid(config(['name'], [], 'provider'), [network], secrets)).toThrow(/domain "provider"/);
  });

  it('refuses a field that is not in the schema', () => {
    expect(() => assertFeatureConfigValid(config(['name', 'phon']), [network], secrets)).toThrow(/field "phon"/);
  });

  it('refuses verification without the hash key or the DID host', () => {
    expect(() => assertFeatureConfigValid(config(['name']), [network], { ...secrets, hashKey: undefined })).toThrow(/VERIFICATION_HASH_KEY/);
    expect(() => assertFeatureConfigValid(config(['name']), [network], { ...secrets, didHost: undefined })).toThrow(/VERIFICATION_DID_HOST/);
  });

  it('needs no secrets when verification is off everywhere', () => {
    const off: FeatureConfig = { domains: { seeker: { verification: { enabled: false } } } };
    expect(() => assertFeatureConfigValid(off, [network], { hashKey: undefined, didHost: undefined })).not.toThrow();
  });
});

describe('getFeatureConfig and getVerificationSettings', () => {
  it('retries after a failed load, then caches the checked config', async () => {
    vi.mocked(getNetworkConfigs).mockResolvedValue([network]);
    vi.mocked(loadFeatureConfig).mockRejectedValueOnce(new Error('bad json')).mockResolvedValue(config(['name'], ['email']));
    await expect(getFeatureConfig()).rejects.toThrow('bad json');
    expect(await getFeatureConfig()).toEqual(config(['name'], ['email']));
    expect(await getFeatureConfig()).toEqual(config(['name'], ['email']));
    expect(loadFeatureConfig).toHaveBeenCalledTimes(2);
  });

  it('returns the settings only for a served domain with verification on', async () => {
    expect(await getVerificationSettings('blue_dot', 'seeker')).toMatchObject({ enabled: true, fields: { required: ['name'] } });
    expect(await getVerificationSettings('blue_dot', 'provider')).toBeNull();
    expect(await getVerificationSettings('other_dot', 'seeker')).toBeNull();
  });
});

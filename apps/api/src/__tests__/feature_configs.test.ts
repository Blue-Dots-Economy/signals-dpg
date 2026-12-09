import { describe, expect, it, vi } from 'vitest';
import type { FeatureConfig, NetworkConfigDocument } from '@dpg/schemas';

vi.mock('@/config', () => ({
  apiConfig: { served_domains: [{ network: 'blue_dot', domain: 'seeker' }] },
  verificationConfig: {},
}));
vi.mock('@/network_configs', () => ({ getNetworkConfigs: vi.fn() }));

const { assertFeatureConfigValid } = await import('../feature_configs.js');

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

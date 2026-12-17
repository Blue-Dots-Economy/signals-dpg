import { describe, expect, it } from 'vitest';
import { FeatureConfigSchema } from '../feature_config';

const on = (fields: { required: string[]; optional?: string[] }, extra: Record<string, unknown> = {}) => ({
  domains: { seeker: { verification: { enabled: true, level: 'verification', fields, ...extra } } },
});

describe('FeatureConfigSchema', () => {
  it('accepts a valid file and defaults the bulk confirmation to mandatory', () => {
    const parsed = FeatureConfigSchema.parse(on({ required: ['name', 'phone'], optional: ['email'] }));
    const verification = parsed.domains.seeker?.verification;
    expect(verification?.enabled && verification.bulk_upload_confirmation).toBe('mandatory');
  });

  it('accepts verification switched off', () => {
    expect(FeatureConfigSchema.safeParse({ domains: { provider: { verification: { enabled: false } } } }).success).toBe(true);
  });

  it.each([
    ['an unknown top-level key', { domains: {}, extra: true }],
    ['an unknown key in a domain', { domains: { seeker: { vectorization: {} } } }],
    ['the vc level', on({ required: ['name'] }, { level: 'vc' })],
    ['verification on with no required field', on({ required: [] })],
    ['a field in both lists', on({ required: ['name'], optional: ['name'] })],
    ['a field name that is not plain', on({ required: ['contact:phone'] })],
    ['a bad confirmation value', on({ required: ['name'] }, { bulk_upload_confirmation: 'sometimes' })],
  ])('rejects %s', (_label, value) => {
    expect(FeatureConfigSchema.safeParse(value).success).toBe(false);
  });
});

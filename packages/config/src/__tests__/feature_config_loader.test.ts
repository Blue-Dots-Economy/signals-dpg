import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadFeatureConfig } from '../feature_config_loader';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'feature-config-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const networkFile = () => join(dir, 'network.json');

describe('loadFeatureConfig', () => {
  it('returns null in remote mode', async () => {
    expect(await loadFeatureConfig({ source: 'remote', networkLocalFile: networkFile() })).toBeNull();
  });

  it('returns null when there is no config.json beside network.json', async () => {
    expect(await loadFeatureConfig({ source: 'local', networkLocalFile: networkFile() })).toBeNull();
  });

  it('parses a valid config.json', async () => {
    const config = {
      domains: {
        seeker: {
          verification: { enabled: true, level: 'verification', bulk_upload_confirmation: 'optional', fields: { required: ['name'], optional: [] } },
        },
      },
    };
    await writeFile(join(dir, 'config.json'), JSON.stringify(config));
    expect(await loadFeatureConfig({ source: 'local', networkLocalFile: networkFile() })).toMatchObject(config);
  });

  it('throws on a file that is not valid JSON or does not match the schema', async () => {
    await writeFile(join(dir, 'config.json'), '{not json');
    await expect(loadFeatureConfig({ source: 'local', networkLocalFile: networkFile() })).rejects.toThrow();
    await writeFile(join(dir, 'config.json'), JSON.stringify({ domains: { seeker: { verification: { enabled: 'yes' } } } }));
    await expect(loadFeatureConfig({ source: 'local', networkLocalFile: networkFile() })).rejects.toThrow();
  });
});

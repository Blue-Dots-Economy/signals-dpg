import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  describe('remote mode', () => {
    const networkUrl = 'https://schemas.example.org/blue_dot/up-gzb/network.json';
    const config = { domains: { seeker: { verification: { enabled: false } } } };

    it('fetches config.json from the folder the network was fetched from', async () => {
      const fetchFn = vi.fn(async () => new Response(JSON.stringify(config), { status: 200 }));
      expect(await loadFeatureConfig({ source: 'remote', networkSourceUrl: networkUrl, fetchFn })).toMatchObject(config);
      expect(fetchFn).toHaveBeenCalledWith('https://schemas.example.org/blue_dot/up-gzb/config.json');
    });

    it('returns null when there is no config.json at the remote folder', async () => {
      const fetchFn = vi.fn(async () => new Response('not found', { status: 404 }));
      expect(await loadFeatureConfig({ source: 'remote', networkSourceUrl: networkUrl, fetchFn })).toBeNull();
    });

    it('throws when the fetch fails for any other reason', async () => {
      const failing = vi.fn(async () => new Response('down', { status: 503 }));
      await expect(loadFeatureConfig({ source: 'remote', networkSourceUrl: networkUrl, fetchFn: failing })).rejects.toThrow();
      const unreachable = vi.fn(async () => {
        throw new TypeError('fetch failed');
      });
      await expect(loadFeatureConfig({ source: 'remote', networkSourceUrl: networkUrl, fetchFn: unreachable })).rejects.toThrow();
    });

    it('throws on a fetched file that does not match the schema', async () => {
      const fetchFn = vi.fn(async () => new Response(JSON.stringify({ domains: { seeker: { verification: { enabled: 'yes' } } } })));
      await expect(loadFeatureConfig({ source: 'remote', networkSourceUrl: networkUrl, fetchFn })).rejects.toThrow();
    });

    it('throws when the network has no source URL', async () => {
      await expect(loadFeatureConfig({ source: 'remote', networkSourceUrl: undefined })).rejects.toThrow(/source URL/);
    });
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

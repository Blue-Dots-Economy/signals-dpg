import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadNetworkLocale } from '../network_locale_loader';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'network-locale-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const networkLocalFile = () => join(dir, 'network.json');
const hi = { schemas: { 'seeker/profile_1.0': { title: 'प्रोफ़ाइल' } }, _review: { pending: [] } };

describe('loadNetworkLocale', () => {
  describe('local mode', () => {
    it('reads locales/<locale>.json beside network.json', async () => {
      await mkdir(join(dir, 'locales'));
      await writeFile(join(dir, 'locales', 'hi.json'), JSON.stringify(hi));
      expect(await loadNetworkLocale({ source: 'local', networkLocalFile: networkLocalFile(), locale: 'hi' })).toEqual(hi);
    });

    it('reads another file in locales/ when one is named', async () => {
      const consent = { documents: { terms: { '1': { title: 'ನಿಯಮಗಳು' } } } };
      await mkdir(join(dir, 'locales'), { recursive: true });
      await writeFile(join(dir, 'locales', 'consent.kn.json'), JSON.stringify(consent));
      expect(
        await loadNetworkLocale({ source: 'local', networkLocalFile: networkLocalFile(), locale: 'kn', file: 'consent.kn.json' }),
      ).toEqual(consent);
      await writeFile(join(dir, 'locales', 'consent.te.json'), '{ not json');
      await expect(
        loadNetworkLocale({ source: 'local', networkLocalFile: networkLocalFile(), locale: 'te', file: 'consent.te.json' }),
      ).rejects.toThrow();
    });

    it('returns null when that language has no file', async () => {
      expect(await loadNetworkLocale({ source: 'local', networkLocalFile: networkLocalFile(), locale: 'mr' })).toBeNull();
    });

    it('throws on a file that is not valid JSON or not label text', async () => {
      await mkdir(join(dir, 'locales'));
      await writeFile(join(dir, 'locales', 'te.json'), '{ not json');
      await expect(loadNetworkLocale({ source: 'local', networkLocalFile: networkLocalFile(), locale: 'te' })).rejects.toThrow();
      await writeFile(join(dir, 'locales', 'or.json'), JSON.stringify({ schemas: { x: { title: 1 } } }));
      await expect(loadNetworkLocale({ source: 'local', networkLocalFile: networkLocalFile(), locale: 'or' })).rejects.toThrow(/locales\/or\.json/);
    });
  });

  describe('remote mode', () => {
    const networkUrl = 'https://schemas.example.org/blue_dot/ka-dhwd/network.json';

    it('fetches locales/<locale>.json from the folder the network came from', async () => {
      const fetchFn = vi.fn(async () => new Response(JSON.stringify(hi), { status: 200 }));
      expect(await loadNetworkLocale({ source: 'remote', networkSourceUrl: networkUrl, locale: 'hi', fetchFn })).toEqual(hi);
      expect(fetchFn).toHaveBeenCalledWith('https://schemas.example.org/blue_dot/ka-dhwd/locales/hi.json');
    });

    it('returns null on 404 and throws on any other failure', async () => {
      const missing = vi.fn(async () => new Response('not found', { status: 404 }));
      expect(await loadNetworkLocale({ source: 'remote', networkSourceUrl: networkUrl, locale: 'kn', fetchFn: missing })).toBeNull();
      const down = vi.fn(async () => new Response('down', { status: 503 }));
      await expect(loadNetworkLocale({ source: 'remote', networkSourceUrl: networkUrl, locale: 'kn', fetchFn: down })).rejects.toThrow();
    });

    it('throws when the network was loaded without a source URL', async () => {
      await expect(loadNetworkLocale({ source: 'remote', networkSourceUrl: undefined, locale: 'hi' })).rejects.toThrow(/source URL/);
    });
  });
});

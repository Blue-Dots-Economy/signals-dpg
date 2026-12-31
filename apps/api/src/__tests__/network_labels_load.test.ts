import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkConfigSchema, type LabelTree } from '@dpg/schemas';

vi.mock('@/config', () => ({
  apiConfig: {
    network_config_source: 'local',
    network_config_local_file: '/cfg/blue_dot/network.json',
    served_domains: [{ network: 'blue_dot', domain: 'seeker' }],
  },
}));
vi.mock('@/network_configs', () => ({ getNetworkConfigs: vi.fn() }));
vi.mock('@dpg/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/config')>()),
  loadNetworkLocale: vi.fn(),
}));

const { getNetworkConfigs } = await import('@/network_configs');
const { loadNetworkLocale } = await import('@dpg/config');

const blueDot: unknown = JSON.parse(
  readFileSync(new URL('../../../../examples/schemas/blue_dot/network.json', import.meta.url), 'utf8'),
);
const network = (id: string, supported?: string[]) =>
  NetworkConfigSchema.parse({
    ...(typeof blueDot === 'object' && blueDot !== null ? blueDot : {}),
    id,
    ...(supported ? { languages: { default: 'en', supported } } : {}),
  });

const at = (tree: LabelTree, ...path: string[]): unknown =>
  path.reduce<unknown>((node, key) => (typeof node === 'object' && node !== null && key in node ? Object(node)[key] : undefined), tree);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

async function load() {
  const { getNetworkLabels } = await import('@/network_labels');
  return getNetworkLabels();
}

describe('getNetworkLabels', () => {
  it('serves English built from network.json and each supported language that has a file', async () => {
    vi.mocked(getNetworkConfigs).mockResolvedValue([network('blue_dot', ['en', 'hi', 'mr']), network('purple_dot', ['en'])]);
    vi.mocked(loadNetworkLocale).mockImplementation(async (opts) =>
      opts.locale === 'hi' ? { schemas: { 'seeker/profile_1.0': { title: 'प्रोफ़ाइल' } } } : null,
    );
    const sets = await load();
    expect([...sets.keys()]).toEqual(['blue_dot']);
    const blue = sets.get('blue_dot');
    expect([...(blue?.keys() ?? [])]).toEqual(['en', 'hi']);
    const hi = blue?.get('hi')?.labels ?? {};
    expect(at(hi, 'schemas', 'seeker/profile_1.0', 'title')).toBe('प्रोफ़ाइल');
    expect(at(hi, 'schemas', 'seeker/profile_1.0', 'properties', 'gender', 'title')).toBe('Gender');
    expect(at(blue?.get('en')?.labels ?? {}, 'schemas', 'seeker/profile_1.0', 'title')).toBe('Job Seeker Profile 1.0');
    expect(vi.mocked(loadNetworkLocale).mock.calls.map(([o]) => o.locale)).toEqual(['hi', 'mr']);
    expect(vi.mocked(loadNetworkLocale).mock.calls[0]?.[0]).toMatchObject({ source: 'local', networkLocalFile: '/cfg/blue_dot/network.json' });
  });

  it('serves English only when network.json declares no languages', async () => {
    vi.mocked(getNetworkConfigs).mockResolvedValue([network('blue_dot')]);
    const sets = await load();
    expect([...(sets.get('blue_dot')?.keys() ?? [])]).toEqual(['en']);
    expect(loadNetworkLocale).not.toHaveBeenCalled();
  });

  it('gives the same labels the same ETag and different labels a different one', async () => {
    vi.mocked(getNetworkConfigs).mockResolvedValue([network('blue_dot', ['en', 'hi'])]);
    vi.mocked(loadNetworkLocale).mockResolvedValue({ schemas: { 'seeker/profile_1.0': { title: 'प्रोफ़ाइल' } } });
    const first = (await load()).get('blue_dot');
    vi.resetModules();
    const again = (await load()).get('blue_dot');
    expect(first?.get('en')?.etag).toMatch(/^"[\w-]+"$/);
    expect(first?.get('en')?.etag).toBe(again?.get('en')?.etag);
    expect(first?.get('en')?.etag).not.toBe(first?.get('hi')?.etag);
  });

  it('serves renamed English text and a new ETag after a refresh', async () => {
    const renamed = network('blue_dot');
    const profile = renamed.domains.find((d) => d.id === 'seeker')?.item_schemas['profile_1.0'];
    vi.mocked(getNetworkConfigs).mockResolvedValueOnce([network('blue_dot')]).mockResolvedValueOnce([
      { ...renamed, domains: renamed.domains.map((d) => (d.id === 'seeker' ? { ...d, item_schemas: { ...d.item_schemas, 'profile_1.0': { ...profile, title: 'Renamed Profile' } } } : d)) },
    ]);
    const { getNetworkLabels, refreshNetworkLabels } = await import('@/network_labels');
    const before = (await getNetworkLabels()).get('blue_dot')?.get('en');
    await refreshNetworkLabels();
    const after = (await getNetworkLabels()).get('blue_dot')?.get('en');
    expect(at(before?.labels ?? {}, 'schemas', 'seeker/profile_1.0', 'title')).toBe('Job Seeker Profile 1.0');
    expect(at(after?.labels ?? {}, 'schemas', 'seeker/profile_1.0', 'title')).toBe('Renamed Profile');
    expect(after?.etag).not.toBe(before?.etag);
  });

  it('skips a language whose file fails to load and still serves the others', async () => {
    vi.mocked(getNetworkConfigs).mockResolvedValue([network('blue_dot', ['en', 'hi', 'mr'])]);
    vi.mocked(loadNetworkLocale).mockImplementation(async (opts) => {
      if (opts.locale === 'hi') throw new Error('locales/hi.json: invalid');
      return { schemas: { 'seeker/profile_1.0': { title: 'प्रोफाइल' } } };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const blue = (await load()).get('blue_dot');
    expect([...(blue?.keys() ?? [])]).toEqual(['en', 'mr']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"hi" labels failed to load; serving English'), expect.any(Error));
  });

  it('keeps the last good copy of a language, and of all labels, when a refresh fails', async () => {
    vi.mocked(getNetworkConfigs).mockResolvedValue([network('blue_dot', ['en', 'hi'])]);
    vi.mocked(loadNetworkLocale).mockResolvedValueOnce({ schemas: { 'seeker/profile_1.0': { title: 'प्रोफ़ाइल' } } });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { getNetworkLabels, refreshNetworkLabels } = await import('@/network_labels');
    const before = (await getNetworkLabels()).get('blue_dot')?.get('hi');

    vi.mocked(loadNetworkLocale).mockRejectedValueOnce(new Error('unreachable'));
    await refreshNetworkLabels();
    expect((await getNetworkLabels()).get('blue_dot')?.get('hi')).toBe(before);

    vi.mocked(getNetworkConfigs).mockRejectedValueOnce(new Error('config down'));
    await refreshNetworkLabels();
    expect((await getNetworkLabels()).get('blue_dot')?.get('hi')).toBe(before);
  });
});

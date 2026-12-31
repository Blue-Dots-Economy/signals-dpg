import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkConfigSchema, parseConsentConfigDocument, type LabelTree, type NetworkLocaleFile } from '@dpg/schemas';

vi.mock('@/config', () => ({
  apiConfig: {
    network_config_source: 'local',
    network_config_local_file: '/cfg/blue_dot/network.json',
    consent_config_source: 'local',
    consent_support_email: 'help@example.org',
    served_domains: [{ network: 'blue_dot', domain: 'seeker' }],
  },
}));
vi.mock('@/network_configs', () => ({ getNetworkConfigs: vi.fn() }));
vi.mock('@/consent_configs', () => ({ getConsentConfigs: vi.fn() }));
vi.mock('@dpg/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/config')>()),
  loadNetworkLocale: vi.fn(),
}));

const { getNetworkConfigs } = await import('@/network_configs');
const { getConsentConfigs } = await import('@/consent_configs');
const { loadNetworkLocale } = await import('@dpg/config');

const blueDot: unknown = JSON.parse(
  readFileSync(new URL('../../../../examples/schemas/blue_dot/network.json', import.meta.url), 'utf8'),
);
const network = NetworkConfigSchema.parse({
  ...(typeof blueDot === 'object' && blueDot !== null ? blueDot : {}),
  id: 'blue_dot',
  languages: { default: 'en', supported: ['en', 'kn', 'hi'] },
});

const doc = (current: number, versions: number[]) => ({
  current_version: current,
  versions: versions.map((v) => ({ version: v, title: `Terms v${v}`, content: `Text v${v}`, effective_from: '2026-01-01' })),
});
const statement = { current_version: 1, versions: [{ version: 1, statement: 'I agree.', effective_from: '2026-01-01' }] };
const consent = parseConsentConfigDocument({
  documents: { terms: doc(2, [1, 2]), privacy: doc(1, [1]), profile_creation: statement },
  actions: { apply: { initiate: statement, accept: statement } },
});

const at = (tree: LabelTree | undefined, ...path: string[]): unknown =>
  path.reduce<unknown>((node, key) => (typeof node === 'object' && node !== null && key in node ? Object(node)[key] : undefined), tree);

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.mocked(getNetworkConfigs).mockResolvedValue([network]);
  vi.mocked(getConsentConfigs).mockResolvedValue([
    { network: 'blue_dot', brand: null, config: consent },
    { network: 'blue_dot', brand: 'upsdm', config: { documents: { terms: doc(1, [1]) } } },
  ]);
});

async function load() {
  const { getNetworkLabels } = await import('@/network_labels');
  return getNetworkLabels();
}

describe('getNetworkLabels consent text (#1277)', () => {
  it('serves a language with only a consent file, keeping translations that match a version', async () => {
    vi.mocked(loadNetworkLocale).mockImplementation(async (opts) =>
      opts.locale === 'kn' && opts.file === 'consent.kn.json'
        ? {
            documents: {
              terms: { '2': { title: 'ನಿಯಮಗಳು', content: 'ಸಹಾಯ: __SUPPORT_EMAIL__' }, '9': { title: 'ಇಲ್ಲ' } },
              unknown_doc: { '1': { title: 'x' } },
            },
            actions: { apply: { initiate: { '1': { statement: 'ನಾನು ಒಪ್ಪುತ್ತೇನೆ.', extra: 'x' } } } },
          }
        : null,
    );
    const blue = (await load()).get('blue_dot');
    expect([...(blue?.keys() ?? [])]).toEqual(['en', 'kn']);
    const kn = blue?.get('kn')?.labels;
    expect(at(kn, 'consent')).toEqual({
      documents: { terms: { '2': { title: 'ನಿಯಮಗಳು', content: 'ಸಹಾಯ: help@example.org' } } },
      actions: { apply: { initiate: { '1': { statement: 'ನಾನು ಒಪ್ಪುತ್ತೇನೆ.' } } } },
    });
    expect(at(kn, 'schemas', 'seeker/profile_1.0', 'title')).toBe('Job Seeker Profile 1.0');
    expect(at(blue?.get('en')?.labels, 'consent')).toBeUndefined();
  });

  it('keeps role nouns only for the network domain ids', async () => {
    vi.mocked(loadNetworkLocale).mockImplementation(async (opts) =>
      opts.file === 'consent.kn.json'
        ? { roles: { seeker: 'ಉದ್ಯೋಗಾಕಾಂಕ್ಷಿ', provider: 'ಉದ್ಯೋಗದಾತ', tourist: 'x' }, documents: { privacy: { '1': { title: 'ಗೌಪ್ಯತೆ' } } } }
        : null,
    );
    const kn = (await load()).get('blue_dot')?.get('kn')?.labels;
    expect(at(kn, 'consent', 'roles')).toEqual({ seeker: 'ಉದ್ಯೋಗಾಕಾಂಕ್ಷಿ', provider: 'ಉದ್ಯೋಗದಾತ' });
  });

  it('adds no consent group when the consent file has nothing that matches', async () => {
    const unmatched: NetworkLocaleFile = { documents: { terms: { '7': { title: 'शर्तें' } } } };
    const labels: NetworkLocaleFile = { network: {} };
    vi.mocked(loadNetworkLocale).mockImplementation(async (opts) => {
      if (opts.file === 'consent.hi.json') return unmatched;
      return opts.file ? null : labels;
    });
    const hi = (await load()).get('blue_dot')?.get('hi')?.labels;
    expect(hi).toBeDefined();
    expect(at(hi, 'consent')).toBeUndefined();
  });

  it('serves a translation for a new consent version after the labels are refreshed', async () => {
    vi.mocked(loadNetworkLocale).mockImplementation(async (opts) =>
      opts.file === 'consent.kn.json' ? { documents: { terms: { '3': { title: 'ಹೊಸ ನಿಯಮಗಳು' } } } } : null,
    );
    const { getNetworkLabels, refreshNetworkLabels } = await import('@/network_labels');
    const before = (await getNetworkLabels()).get('blue_dot')?.get('kn');
    vi.mocked(getConsentConfigs).mockResolvedValue([
      { network: 'blue_dot', brand: null, config: parseConsentConfigDocument({ ...consent, documents: { ...consent.documents, terms: doc(3, [1, 2, 3]) } }) },
    ]);
    await refreshNetworkLabels();
    const after = (await getNetworkLabels()).get('blue_dot')?.get('kn');
    expect(before).toBeUndefined();
    expect(at(after?.labels, 'consent', 'documents', 'terms', '3', 'title')).toBe('ಹೊಸ ನಿಯಮಗಳು');
    expect(after?.etag).toMatch(/^"[\w-]+"$/);
  });
});

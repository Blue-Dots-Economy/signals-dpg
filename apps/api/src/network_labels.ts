import { createHash } from 'node:crypto';
import { loadNetworkLocale } from '@dpg/config';
import {
  buildEnglishLabels,
  consentLabels,
  localeFileLabels,
  mergeLabels,
  pickTranslated,
  type LabelTree,
  type NetworkConfigDocument,
} from '@dpg/schemas';
import { apiConfig } from '@/config';
import { getConsentConfigs } from '@/consent_configs';
import { getNetworkConfigs } from '@/network_configs';

const ENGLISH = 'en';

export interface LocaleLabels {
  labels: LabelTree;
  /** Quoted strong ETag: a hash of the labels as served. */
  etag: string;
}

/** Per served network: the label set for every language it has a file for, plus English. */
export type NetworkLabelSets = Map<string, Map<string, LocaleLabels>>;

let labelsPromise: Promise<NetworkLabelSets> | null = null;

function withEtag(labels: LabelTree): LocaleLabels {
  const hash = createHash('sha256').update(JSON.stringify(labels)).digest('base64url');
  return { labels, etag: `"${hash}"` };
}

const SUPPORT_EMAIL_PLACEHOLDER = '__SUPPORT_EMAIL__';

function withSupportEmail(tree: LabelTree): LabelTree {
  return Object.fromEntries(
    Object.entries(tree).map(([key, value]) => [
      key,
      typeof value === 'string'
        ? value.split(SUPPORT_EMAIL_PLACEHOLDER).join(apiConfig.consent_support_email)
        : withSupportEmail(value),
    ]),
  );
}

/**
 * Translated consent text (signals-dpg#1277) from `locales/consent.<locale>.json`,
 * kept only where it matches a document version in the network's own consent.json.
 * Consent config is read from disk only, so remote mode has none.
 */
async function loadConsentLabels(network: NetworkConfigDocument, locale: string): Promise<LabelTree | null> {
  if (apiConfig.consent_config_source !== 'local') return null;
  const consent = (await getConsentConfigs()).find((c) => c.network === network.id && c.brand === null);
  if (!consent) return null;
  const file = await loadNetworkLocale({
    source: 'local',
    networkLocalFile: apiConfig.network_config_local_file,
    locale,
    file: `consent.${locale}.json`,
  });
  if (!file) return null;
  const picked = pickTranslated(consentLabels(consent.config), withSupportEmail(localeFileLabels(file)));
  return Object.keys(picked).length > 0 ? picked : null;
}

async function loadForNetwork(network: NetworkConfigDocument): Promise<Map<string, LocaleLabels>> {
  const english = buildEnglishLabels(network);
  const sets = new Map<string, LocaleLabels>([[ENGLISH, withEtag(english)]]);
  const locales = (network.languages?.supported ?? []).filter((l) => l !== ENGLISH);
  const files = await Promise.all(
    locales.map((locale) =>
      Promise.all([
        loadNetworkLocale(
          apiConfig.network_config_source === 'local'
            ? { source: 'local', networkLocalFile: apiConfig.network_config_local_file, locale }
            : { source: 'remote', networkSourceUrl: network.source_url, locale },
        ),
        loadConsentLabels(network, locale),
      ]).then(([file, consent]) => [locale, file, consent] as const),
    ),
  );
  for (const [locale, file, consent] of files) {
    if (!file && !consent) continue;
    const labels = file ? mergeLabels(english, localeFileLabels(file)) : english;
    sets.set(locale, withEtag(consent ? { ...labels, consent } : labels));
  }
  return sets;
}

async function load(): Promise<NetworkLabelSets> {
  const served = new Set(apiConfig.served_domains.map((b) => b.network));
  const networks = (await getNetworkConfigs()).filter((n) => served.has(n.id));
  const entries = await Promise.all(networks.map(async (n) => [n.id, await loadForNetwork(n)] as const));
  return new Map(entries);
}

/** The served networks' labels (signals-dpg#809), cached until refreshed. Awaited at boot, so a bad locale file fails it. */
export function getNetworkLabels(): Promise<NetworkLabelSets> {
  return labelsPromise ?? refreshNetworkLabels();
}

/** Rebuilds the labels from the current network configs; called when those configs are refreshed. */
export function refreshNetworkLabels(): Promise<NetworkLabelSets> {
  const pending = load();
  pending.catch(() => {
    if (labelsPromise === pending) labelsPromise = null;
  });
  labelsPromise = pending;
  return pending;
}

/** Best `Accept-Language` match in `available`, by q order; `hi-IN` matches `hi`. English when nothing matches. */
export function pickLocale(acceptLanguage: string | undefined, available: ReadonlySet<string>): string {
  const wanted = (acceptLanguage ?? '')
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const weight = q ? Number(q.slice(2)) : 1;
      return { base: tag.trim().toLowerCase().split('-')[0] ?? '', weight: Number.isFinite(weight) ? weight : 0, index };
    })
    .filter((t) => t.base !== '' && t.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  return wanted.find((t) => available.has(t.base))?.base ?? ENGLISH;
}

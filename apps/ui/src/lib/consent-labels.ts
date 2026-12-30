import type { ConsentConfigDocument } from '@dpg/schemas';
import type { LabelTree } from '@dpg/schemas/network_labels';

/**
 * Consent text in the user's language (signals-dpg#1277). `labels.consent`
 * holds translations by document version; a version without one stays in
 * English. Versions, dates and what gets recorded never change.
 */

const isTree = (v: unknown): v is LabelTree => typeof v === 'object' && v !== null && !Array.isArray(v);
const group = (v: unknown): LabelTree | undefined => (isTree(v) ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

type Version = { version: number; title?: string; content?: string; statement?: string };
type Doc<V extends Version> = { current_version: number; versions: V[] };

function translateVersion<V extends Version>(version: V, labels: LabelTree | undefined): V {
  if (!labels) return version;
  const out = { ...version };
  for (const field of ['title', 'content', 'statement'] as const) {
    const value = text(labels[field]);
    if (value !== undefined && typeof version[field] === 'string') out[field] = value;
  }
  return out;
}

/**
 * `fallback` finds a translation made for an identical English text elsewhere:
 * the under-18 terms and privacy usually repeat the adult ones word for word,
 * so the locale files carry them once.
 */
function translateDoc<V extends Version>(
  doc: Doc<V>,
  labels: LabelTree | undefined,
  fallback?: (version: V) => LabelTree | undefined,
): Doc<V> {
  return {
    ...doc,
    versions: doc.versions.map((v) => translateVersion(v, group(labels?.[String(v.version)]) ?? fallback?.(v))),
  };
}

function sameText(a: Version, b: Version): boolean {
  return a.title === b.title && a.content === b.content && a.statement === b.statement;
}

/** The adult translation of a version whose English text matches `version` exactly. */
function adultTranslation(
  adult: Doc<Version> | undefined,
  adultLabels: LabelTree | undefined,
): (version: Version) => LabelTree | undefined {
  return (version) => {
    const match = adult?.versions.find((a) => sameText(a, version));
    return match ? group(adultLabels?.[String(match.version)]) : undefined;
  };
}

export function localizeConsentConfig(
  config: ConsentConfigDocument,
  labels: LabelTree | null | undefined,
): ConsentConfigDocument {
  if (!labels) return config;
  const docs = group(labels.documents);
  const u18 = group(labels.u18_documents);
  const actions = group(labels.actions);
  const { terms, privacy, profile_creation } = config.documents;

  const out: ConsentConfigDocument = {
    ...config,
    documents: {
      terms: translateDoc(terms, group(docs?.terms)),
      privacy: translateDoc(privacy, group(docs?.privacy)),
      profile_creation: translateDoc(profile_creation, group(docs?.profile_creation)),
    },
  };
  if (config.u18_documents) {
    const minor = config.u18_documents;
    out.u18_documents = {
      ...minor,
      terms: translateDoc(minor.terms, group(u18?.terms), adultTranslation(terms, group(docs?.terms))),
      privacy: translateDoc(minor.privacy, group(u18?.privacy), adultTranslation(privacy, group(docs?.privacy))),
      profile_creation: translateDoc(minor.profile_creation, group(u18?.profile_creation)),
      guardian_declaration: translateDoc(minor.guardian_declaration, group(u18?.guardian_declaration)),
      ...(minor.adult_declaration
        ? { adult_declaration: translateDoc(minor.adult_declaration, group(u18?.adult_declaration)) }
        : {}),
    };
  }
  if (config.actions) {
    out.actions = Object.fromEntries(
      Object.entries(config.actions).map(([type, stages]) => {
        const own = group(actions?.[type]);
        return [
          type,
          { initiate: translateDoc(stages.initiate, group(own?.initiate)), accept: translateDoc(stages.accept, group(own?.accept)) },
        ];
      }),
    );
  }
  return out;
}

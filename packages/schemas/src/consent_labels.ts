import type { ConsentConfigDocument, PartialConsentConfig } from './consent_config';
import type { LabelTree } from './network_labels';

/**
 * Consent text as labels (signals-dpg#1277): every document and action
 * statement by version, so a translation is tied to the version it was made
 * for and never shows against newer English text.
 *
 *   { documents: { terms: { "2": { title, content } } },
 *     u18_documents: { … },
 *     actions: { apply: { initiate: { "2": { statement } } } } }
 */

type VersionText = { version: number; title?: string; content?: string; statement?: string };
type VersionedDocument = { versions: readonly VersionText[] };

const TEXT_FIELDS = ['title', 'content', 'statement'] as const;

function versionsText(doc: VersionedDocument): LabelTree {
  const out: LabelTree = {};
  for (const version of doc.versions) {
    const text: LabelTree = {};
    for (const field of TEXT_FIELDS) {
      const value = version[field];
      if (typeof value === 'string') text[field] = value;
    }
    out[String(version.version)] = text;
  }
  return out;
}

function groupText(group: Record<string, VersionedDocument | undefined>): LabelTree {
  const out: LabelTree = {};
  for (const [name, doc] of Object.entries(group)) {
    if (doc) out[name] = versionsText(doc);
  }
  return out;
}

/** The English text of a consent config, shaped like a consent locale file. */
export function consentLabels(config: ConsentConfigDocument | PartialConsentConfig): LabelTree {
  const out: LabelTree = {};
  if (config.documents) out.documents = groupText(config.documents);
  if (config.u18_documents) out.u18_documents = groupText(config.u18_documents);
  if (config.actions) {
    out.actions = Object.fromEntries(Object.entries(config.actions).map(([type, stages]) => [type, groupText(stages)]));
  }
  return out;
}

/**
 * The parts of `translated` that match text in `english`. Unknown documents,
 * versions and fields are dropped, and nothing is filled in from English, so
 * the result holds only real translations.
 */
export function pickTranslated(english: LabelTree, translated: LabelTree): LabelTree {
  const out: LabelTree = {};
  for (const [key, value] of Object.entries(translated)) {
    const base = english[key];
    if (typeof base === 'string') {
      if (typeof value === 'string' && value.trim() !== '') out[key] = value;
    } else if (base !== undefined && typeof value !== 'string') {
      const picked = pickTranslated(base, value);
      if (Object.keys(picked).length > 0) out[key] = picked;
    }
  }
  return out;
}

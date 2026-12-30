/**
 * The account's own terms/privacy gate, read and written for `AccountGateHost`
 * (through `lib/post-login-gates`). The account holder is always an adult, so
 * only the adult documents are asked; rows about a profile do not count.
 * State comes from `GET /consent-records?latest=true`; an acceptance is
 * written with `POST /consent-records` (signals-dpg#1061).
 *
 * @module lib/consent-gate
 */
import type { ConsentConfigDocument, ConsentRecord } from '@dpg/schemas';
import i18n from '@/i18n';
import { mergeConsentConfig } from '@/hooks/use-consent-config';
import { fetchConsentConfigs, listConsent, recordConsent, staleConsentVersion } from '@/lib/consent-api';
import { localizeConsentConfig } from '@/lib/consent-labels';
import { fetchNetworkLabels } from '@/lib/network-labels';

/** Which document set a user's consent applies to. Mirrors the API's type. */
export type ConsentVariant = 'adult' | 'u18';

/** The two documents the login gate cares about. */
export type GateCategory = 'terms' | 'privacy';

export const GATE_CATEGORIES = ['terms', 'privacy'] as const satisfies readonly GateCategory[];

/**
 * The terms/privacy pair that applies to `variant`. Falls back to the adult set
 * when the brand ships no `u18_documents`: most networks configure none, and
 * gating a minor against documents that do not exist would lock them out.
 */
export function consentDocumentSet(
  config: ConsentConfigDocument,
  variant: ConsentVariant,
): { terms: ConsentConfigDocument['documents']['terms']; privacy: ConsentConfigDocument['documents']['privacy'] } {
  const u18 = config.u18_documents;
  if (variant === 'u18' && u18) return { terms: u18.terms, privacy: u18.privacy };
  return { terms: config.documents.terms, privacy: config.documents.privacy };
}

/** The version of each gate document currently in force for `variant`. */
export function currentGateVersions(
  config: ConsentConfigDocument,
  variant: ConsentVariant,
): Record<GateCategory, number> {
  const docs = consentDocumentSet(config, variant);
  return { terms: docs.terms.current_version, privacy: docs.privacy.current_version };
}

/**
 * Which gate documents this user still owes, compared against `variant`'s
 * versions so a minor who accepted the U18 terms is not re-prompted with the adult ones.
 */
export function outstandingGateCategories(
  config: ConsentConfigDocument,
  variant: ConsentVariant,
  accepted: Record<GateCategory, number[]>,
): GateCategory[] {
  const versions = currentGateVersions(config, variant);
  return GATE_CATEGORIES.filter((c) => !accepted[c].includes(versions[c]));
}

/** The ledger category behind each gate document. */
const LEDGER_CATEGORY = { terms: 'platform_terms', privacy: 'privacy' } as const satisfies Record<GateCategory, ConsentRecord['category']>;

/**
 * Versions the account itself has given per gate document, from the latest
 * row per key. A withdrawn latest row counts as nothing given. Rows about a
 * profile (`item_id` set, e.g. a child's u18 terms from a guardian sign-off)
 * are not the account's own and never satisfy, or block, the account gate.
 */
export function acceptedGateVersions(rows: readonly ConsentRecord[], network: string): Record<GateCategory, number[]> {
  const accepted: Record<GateCategory, number[]> = { terms: [], privacy: [] };
  for (const c of GATE_CATEGORIES) {
    for (const row of rows) {
      if (
        row.network === network &&
        row.item_id == null &&
        row.category === LEDGER_CATEGORY[c] &&
        row.decision === 'given'
      ) {
        accepted[c].push(row.version);
      }
    }
  }
  return accepted;
}

/** The gate documents to record, each at the version that was shown. */
export interface PendingGateConsent {
  network: string;
  /** Null for the network default (theme brand `'standard'`). */
  brand: string | null;
  items: { category: GateCategory; version: number }[];
}

/**
 * What the caller needs to render the modal and record the acceptance. The
 * account holder is always an adult (a minor cannot hold an account), so the
 * account gate always shows, and records, the adult documents.
 */
export interface OutstandingConsent {
  config: ConsentConfigDocument;
  /** Passed to `<ConsentModal variant>`; always `adult` for the account gate. */
  variant: ConsentVariant;
  pendingConsent: PendingGateConsent;
}

/**
 * The gate state for an already-resolved config + status, or null when
 * nothing is outstanding.
 */
export function buildOutstandingConsent(args: {
  config: ConsentConfigDocument;
  network: string;
  /** Raw theme brand; `'standard'` means "no brand" and is stored as null. */
  brand: string | null;
  accepted: Record<GateCategory, number[]>;
}): OutstandingConsent | null {
  const variant: ConsentVariant = 'adult';
  const needed = outstandingGateCategories(args.config, variant, args.accepted);
  if (needed.length === 0) return null;

  const versions = currentGateVersions(args.config, variant);
  return {
    config: args.config,
    variant,
    pendingConsent: {
      network: args.network,
      brand: brandOrNull(args.brand),
      items: needed.map((c) => ({ category: c, version: versions[c] })),
    },
  };
}

export function brandOrNull(brand: string | null | undefined): string | null {
  return brand && brand !== 'standard' ? brand : null;
}

/**
 * Loads the signed-in account's outstanding terms/privacy. Null when nothing
 * is owed or when the network ships no consent config.
 */
export async function loadOutstandingConsent(network: string, brand: string | null): Promise<OutstandingConsent | null> {
  const [rows, configEntries, labels] = await Promise.all([
    listConsent({ network, categories: ['platform_terms', 'privacy'], latest: true }),
    fetchConsentConfigs(network),
    // Translations only change the text shown; without them the gate opens in English.
    fetchNetworkLabels(network, i18n.resolvedLanguage ?? i18n.language ?? 'en').catch(() => null),
  ]);
  const networkDefault = configEntries.find((e) => e.brand === null);
  if (!networkDefault) return null;
  const b = brandOrNull(brand);
  const brandEntry = b ? configEntries.find((e) => e.brand === b) : undefined;
  const consent = labels?.labels.consent;
  const localized = localizeConsentConfig(networkDefault.schema, typeof consent === 'object' ? consent : null);
  return buildOutstandingConsent({
    config: mergeConsentConfig(localized, brandEntry?.schema),
    network,
    brand: b,
    accepted: acceptedGateVersions(rows, network),
  });
}

/**
 * `stale`: a document changed while it was on screen. `currentVersion` is the
 * version the server holds now (0 when it did not say), so the caller can
 * check that what it reloads is that version before asking again.
 */
export type GateWriteResult =
  | { kind: 'recorded' }
  | { kind: 'stale'; category: GateCategory; currentVersion: number };

/** Writes each accepted gate document as its own consent record. */
export async function recordGateConsent(pending: PendingGateConsent): Promise<GateWriteResult> {
  for (const item of pending.items) {
    try {
      await recordConsent({
        network: pending.network,
        ...(pending.brand ? { brand: pending.brand } : {}),
        category: LEDGER_CATEGORY[item.category],
        version: item.version,
      });
    } catch (err) {
      const current = staleConsentVersion(err);
      if (current !== null) return { kind: 'stale', category: item.category, currentVersion: current };
      throw err;
    }
  }
  return { kind: 'recorded' };
}

/**
 * Whether reloaded documents carry the version the 409 named. False means the
 * documents this app can read still differ from what the server checks
 * against, so asking again would only loop.
 */
export function reloadMatchesStale(
  reloaded: OutstandingConsent | null,
  stale: { category: GateCategory; currentVersion: number },
): boolean {
  if (reloaded === null || stale.currentVersion === 0) return true;
  const item = reloaded.pendingConsent.items.find((i) => i.category === stale.category);
  return item === undefined || item.version === stale.currentVersion;
}

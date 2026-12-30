/**
 * `lib/consent-gate` — the login gate's document-set selection (#626).
 *
 * The bug this pins: four call sites each read `config.documents` directly, so
 * a known minor was shown the adult terms and had the acceptance recorded
 * against the adult version. The behaviour worth holding is that the variant
 * drives BOTH the copy and the version that gets written, and that a network
 * shipping no U18 set still lets a minor through rather than locking them out.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { ConsentConfigDocument, ConsentRecord } from '@dpg/schemas';
import { AxiosError, AxiosHeaders } from 'axios';

const listConsent = vi.fn();
const fetchConsentConfigs = vi.fn();
const recordConsent = vi.fn();
vi.mock('@/lib/consent-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/consent-api')>()),
  listConsent: (...a: unknown[]) => listConsent(...a),
  fetchConsentConfigs: (...a: unknown[]) => fetchConsentConfigs(...a),
  recordConsent: (...a: unknown[]) => recordConsent(...a),
}));

const fetchNetworkLabels = vi.fn();
vi.mock('@/lib/network-labels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/network-labels')>()),
  fetchNetworkLabels: (...a: unknown[]) => fetchNetworkLabels(...a),
}));

import {
  acceptedGateVersions,
  brandOrNull,
  buildOutstandingConsent,
  loadOutstandingConsent,
  recordGateConsent,
  reloadMatchesStale,
  consentDocumentSet,
  currentGateVersions,
  outstandingGateCategories,
} from '@/lib/consent-gate';
import { mergeConsentConfig } from '@/hooks/use-consent-config';

const doc = (version: number, title: string) => ({
  current_version: version,
  versions: [{ version, title, content: `${title} body`, effective_from: '2026-01-01' }],
});

const statement = (version: number) => ({
  current_version: version,
  versions: [{ version, statement: 'statement', effective_from: '2026-01-01' }],
});

function config(overrides: Partial<ConsentConfigDocument> = {}): ConsentConfigDocument {
  return {
    documents: {
      terms: doc(2, 'Adult terms'),
      privacy: doc(3, 'Adult privacy'),
      profile_creation: statement(1),
    },
    ...overrides,
  } as ConsentConfigDocument;
}

const withU18 = () =>
  config({
    u18_documents: {
      terms: doc(7, 'U18 terms'),
      privacy: doc(8, 'U18 privacy'),
      profile_creation: statement(1),
      guardian_declaration: statement(1),
    },
  } as unknown as Partial<ConsentConfigDocument>);

describe('consentDocumentSet', () => {
  it('serves the U18 documents to a minor when the brand configures them', () => {
    const docs = consentDocumentSet(withU18(), 'u18');
    expect(docs.terms.versions[0].title).toBe('U18 terms');
    expect(docs.privacy.versions[0].title).toBe('U18 privacy');
  });

  it('serves the adult documents to an adult even when a U18 set exists', () => {
    expect(consentDocumentSet(withU18(), 'adult').terms.versions[0].title).toBe('Adult terms');
  });

  it('falls back to the adult set for a minor when no U18 set is configured', () => {
    // Most shipped networks have none. Gating against documents that do not
    // exist would leave a minor unable to satisfy the gate at all.
    expect(consentDocumentSet(config(), 'u18').terms.versions[0].title).toBe('Adult terms');
  });
});

describe('currentGateVersions / outstandingGateCategories', () => {
  it('compares a minor against the U18 versions, not the adult ones', () => {
    expect(currentGateVersions(withU18(), 'u18')).toEqual({ terms: 7, privacy: 8 });
  });

  it('treats a minor who accepted the adult versions as still owing the U18 ones', () => {
    // The regression that made #626 invisible: accepting v2/v3 looked complete
    // because the gate was diffing against the adult set either way.
    expect(outstandingGateCategories(withU18(), 'u18', { terms: [2], privacy: [3] })).toEqual([
      'terms',
      'privacy',
    ]);
  });

  it('clears the gate once the U18 versions are on file', () => {
    expect(outstandingGateCategories(withU18(), 'u18', { terms: [7], privacy: [8] })).toEqual([]);
  });
});

describe('buildOutstandingConsent', () => {
  it('returns null when nothing is outstanding', () => {
    expect(
      buildOutstandingConsent({
        config: config(),
        network: 'blue_dot',
        brand: 'standard',
        accepted: { terms: [2], privacy: [3] },
      }),
    ).toBeNull();
  });

  it('always asks the account holder for the adult versions, even where u18 copy exists', () => {
    const out = buildOutstandingConsent({
      config: withU18(),
      network: 'blue_dot',
      brand: 'acme',
      accepted: { terms: [], privacy: [] },
    });

    expect(out).not.toBeNull();
    expect(out?.variant).toBe('adult');
    expect(out?.pendingConsent.brand).toBe('acme');
    expect(out?.pendingConsent.items.map((i) => i.category)).toEqual(['terms', 'privacy']);
    expect(out?.pendingConsent.items.map((i) => i.version)).not.toContain(7);
  });

  it("normalises the 'standard' brand to null, matching what the API stores", () => {
    const out = buildOutstandingConsent({
      config: config(),
      network: 'blue_dot',
      brand: 'standard',
      accepted: { terms: [], privacy: [] },
    });
    expect(out?.pendingConsent.brand).toBeNull();
  });

  it('defaults to the adult set when no variant is recorded', () => {
    // Older API, or a response predating #626 — must not crash or silently
    // pick the U18 set for someone whose age was never established.
    const out = buildOutstandingConsent({
      config: withU18(),
      network: 'blue_dot',
      brand: null,
      accepted: { terms: [], privacy: [] },
    });
    expect(out?.variant).toBe('adult');
    expect(out?.pendingConsent.items[0]).toEqual({ category: 'terms', version: 2 });
  });
});

describe('mergeConsentConfig + u18_documents', () => {
  it('keeps the network U18 set when a brand overrides only the adult documents', () => {
    // The second half of #626: the merge dropped `u18_documents` outright, so
    // every BRANDED deployment silently downgraded its minors to adult copy.
    const merged = mergeConsentConfig(withU18(), config({
      documents: { terms: doc(5, 'Brand terms'), privacy: doc(6, 'Brand privacy'), profile_creation: statement(1) },
    }));
    expect(merged.u18_documents?.terms.current_version).toBe(7);
    expect(merged.documents.terms.current_version).toBe(5);
  });

  it('lets a brand override a single U18 document without losing the rest', () => {
    const brandOverride = {
      documents: { terms: doc(5, 'Brand terms'), privacy: doc(6, 'Brand privacy'), profile_creation: statement(1) },
      u18_documents: { terms: doc(11, 'Brand U18 terms') },
    } as unknown as ConsentConfigDocument;

    const merged = mergeConsentConfig(withU18(), brandOverride);
    expect(merged.u18_documents?.terms.current_version).toBe(11);
    expect(merged.u18_documents?.privacy.current_version).toBe(8);
  });

  it('lets a brand introduce a U18 set the network itself does not ship', () => {
    const merged = mergeConsentConfig(config(), withU18());
    expect(merged.u18_documents?.terms.current_version).toBe(7);
  });
});

function row(over: Partial<ConsentRecord>): ConsentRecord {
  return {
    id: 'r',
    account_id: 'acc',
    network: 'blue_dot',
    brand: null,
    category: 'platform_terms',
    version: 2,
    decision: 'given',
    given_by: 'self',
    variant: 'adult',
    item_id: null,
    action_id: null,
    action_type: null,
    stage: null,
    channel: 'app',
    recorded_at: '2026-12-01T00:00:00Z',
    is_current: true,
    ...over,
  } as ConsentRecord;
}

describe('acceptedGateVersions', () => {
  it('collects the given versions per gate document for the network', () => {
    const rows = [
      row({ category: 'platform_terms', version: 2 }),
      row({ category: 'privacy', version: 3 }),
      row({ category: 'privacy', version: 9, network: 'other' }),
    ];
    expect(acceptedGateVersions(rows, 'blue_dot')).toEqual({ terms: [2], privacy: [3] });
  });

  it('counts a withdrawn latest row as nothing given', () => {
    expect(acceptedGateVersions([row({ decision: 'withdrawn' })], 'blue_dot')).toEqual({ terms: [], privacy: [] });
  });

  it("ignores rows about a profile: a child's u18 terms are not the account's own", () => {
    const rows = [
      row({ category: 'platform_terms', version: 7, variant: 'u18', item_id: 'child-1' }),
      row({ category: 'privacy', version: 3 }),
    ];
    expect(acceptedGateVersions(rows, 'blue_dot')).toEqual({ terms: [], privacy: [3] });
  });

  it('brandOrNull drops the standard brand', () => {
    expect(brandOrNull('standard')).toBeNull();
    expect(brandOrNull(undefined)).toBeNull();
    expect(brandOrNull('acme')).toBe('acme');
  });
});

describe('loadOutstandingConsent', () => {
  beforeEach(() => {
    listConsent.mockReset();
    fetchConsentConfigs.mockReset();
    fetchNetworkLabels.mockReset();
    fetchNetworkLabels.mockRejectedValue(new Error('labels unavailable'));
  });

  it('shows the documents in the current language when the labels translate them (#1277)', async () => {
    listConsent.mockResolvedValue([]);
    fetchConsentConfigs.mockResolvedValue([{ brand: null, schema: config() }]);
    fetchNetworkLabels.mockResolvedValue({
      network_id: 'blue_dot',
      locale: 'kn',
      labels: { consent: { documents: { terms: { '2': { title: 'ನಿಯಮಗಳು', content: 'ಪೂರ್ಣ ನಿಯಮಗಳು' } } } } },
    });

    const out = await loadOutstandingConsent('blue_dot', null);

    const terms = out?.config.documents.terms.versions.find((v) => v.version === 2);
    expect(terms).toMatchObject({ title: 'ನಿಯಮಗಳು', content: 'ಪೂರ್ಣ ನಿಯಮಗಳು' });
    expect(out?.config.documents.privacy.versions[0]?.content).toBe('Adult privacy body');
    expect(out?.pendingConsent.items).toEqual([
      { category: 'terms', version: 2 },
      { category: 'privacy', version: 3 },
    ]);
  });

  it('reads the latest records and the merged config, and returns what is owed', async () => {
    listConsent.mockResolvedValue([row({ category: 'platform_terms', version: 2 })]);
    fetchConsentConfigs.mockResolvedValue([{ brand: null, schema: config() }]);

    const out = await loadOutstandingConsent('blue_dot', 'standard');

    expect(listConsent).toHaveBeenCalledWith({ network: 'blue_dot', categories: ['platform_terms', 'privacy'], latest: true });
    expect(out?.pendingConsent).toEqual({ network: 'blue_dot', brand: null, items: [{ category: 'privacy', version: 3 }] });
  });

  it('uses the brand override when the brand ships one', async () => {
    listConsent.mockResolvedValue([]);
    fetchConsentConfigs.mockResolvedValue([
      { brand: null, schema: config() },
      { brand: 'acme', schema: config({ documents: { terms: doc(5, 'B'), privacy: doc(6, 'B'), profile_creation: statement(1) } }) },
    ]);
    const out = await loadOutstandingConsent('blue_dot', 'acme');
    expect(out?.pendingConsent.items).toEqual([
      { category: 'terms', version: 5 },
      { category: 'privacy', version: 6 },
    ]);
    expect(out?.pendingConsent.brand).toBe('acme');
  });

  it('is null when the network ships no consent config', async () => {
    listConsent.mockResolvedValue([]);
    fetchConsentConfigs.mockResolvedValue([]);
    expect(await loadOutstandingConsent('blue_dot', null)).toBeNull();
  });
});

describe('recordGateConsent', () => {
  beforeEach(() => {
    recordConsent.mockReset();
  });
  const pending = {
    network: 'blue_dot',
    brand: 'acme',
    items: [
      { category: 'terms' as const, version: 2 },
      { category: 'privacy' as const, version: 3 },
    ],
  };

  it('records each document as its own consent record', async () => {
    recordConsent.mockResolvedValue({});
    await expect(recordGateConsent(pending)).resolves.toEqual({ kind: 'recorded' });
    expect(recordConsent).toHaveBeenNthCalledWith(1, { network: 'blue_dot', brand: 'acme', category: 'platform_terms', version: 2 });
    expect(recordConsent).toHaveBeenNthCalledWith(2, { network: 'blue_dot', brand: 'acme', category: 'privacy', version: 3 });
  });

  it('omits a null brand', async () => {
    recordConsent.mockResolvedValue({});
    await recordGateConsent({ ...pending, brand: null, items: [pending.items[0]!] });
    expect(recordConsent).toHaveBeenCalledWith({ network: 'blue_dot', category: 'platform_terms', version: 2 });
  });

  it("answers 'stale' on 409 CONSENT_VERSION_STALE", async () => {
    const cfg = { headers: new AxiosHeaders() };
    recordConsent.mockRejectedValue(
      new AxiosError('x', '409', cfg, null, { status: 409, statusText: '', headers: {}, config: cfg, data: { error: 'CONSENT_VERSION_STALE', current_version: 4 } }),
    );
    await expect(recordGateConsent(pending)).resolves.toEqual({ kind: 'stale', category: 'terms', currentVersion: 4 });
  });

  it('names the document that went stale', async () => {
    const cfg = { headers: new AxiosHeaders() };
    recordConsent
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        new AxiosError('x', '409', cfg, null, { status: 409, statusText: '', headers: {}, config: cfg, data: { error: 'CONSENT_VERSION_STALE' } }),
      );
    await expect(recordGateConsent(pending)).resolves.toEqual({ kind: 'stale', category: 'privacy', currentVersion: 0 });
  });

  it('rethrows any other failure', async () => {
    const err = new Error('down');
    recordConsent.mockRejectedValue(err);
    await expect(recordGateConsent(pending)).rejects.toBe(err);
  });
});

describe('reloadMatchesStale', () => {
  const reloaded = (version: number) => ({
    config: config(),
    variant: 'adult' as const,
    pendingConsent: { network: 'blue_dot', brand: null, items: [{ category: 'terms' as const, version }] },
  });
  it('matches when the reloaded document is at the version the server named', () => {
    expect(reloadMatchesStale(reloaded(4), { category: 'terms', currentVersion: 4 })).toBe(true);
  });
  it('does not match when it is still the old version', () => {
    expect(reloadMatchesStale(reloaded(3), { category: 'terms', currentVersion: 4 })).toBe(false);
  });
  it('matches when nothing is owed, the document is no longer owed, or no version was named', () => {
    expect(reloadMatchesStale(null, { category: 'terms', currentVersion: 4 })).toBe(true);
    expect(reloadMatchesStale(reloaded(3), { category: 'privacy', currentVersion: 4 })).toBe(true);
    expect(reloadMatchesStale(reloaded(3), { category: 'terms', currentVersion: 0 })).toBe(true);
  });
});

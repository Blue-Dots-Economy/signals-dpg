import { describe, it, expect } from 'vitest';
import type { ConsentConfigDocument } from '@dpg/schemas';
import { mergeConsentConfig, resolveConsentConfig } from '../use-consent-config';

const termsDoc: ConsentConfigDocument['documents']['terms'] = {
  current_version: 1,
  versions: [{ version: 1, title: 'Terms v1', content: 'Default terms content.', effective_from: '2024-01-01' }],
};

const privacyDoc: ConsentConfigDocument['documents']['privacy'] = {
  current_version: 1,
  versions: [{ version: 1, title: 'Privacy v1', content: 'Default privacy content.', effective_from: '2024-01-01' }],
};

const profileCreationDoc: ConsentConfigDocument['documents']['profile_creation'] = {
  current_version: 1,
  versions: [{ version: 1, statement: 'Default profile creation statement.', effective_from: '2024-01-01' }],
};

const networkDefault: ConsentConfigDocument = {
  documents: {
    terms: termsDoc,
    privacy: privacyDoc,
    profile_creation: profileCreationDoc,
  },
};

const brandPrivacyDoc: ConsentConfigDocument['documents']['privacy'] = {
  current_version: 2,
  versions: [
    { version: 1, title: 'Brand Privacy v1', content: 'Brand privacy v1 content.', effective_from: '2024-01-01' },
    { version: 2, title: 'Brand Privacy v2', content: 'Brand privacy v2 content.', effective_from: '2025-01-01' },
  ],
};

describe('mergeConsentConfig', () => {
  it('brand override of privacy replaces only privacy; terms, profile_creation, and actions inherit from default', () => {
    const brandOverride: ConsentConfigDocument = {
      documents: {
        terms: networkDefault.documents.terms,
        privacy: brandPrivacyDoc,
        profile_creation: networkDefault.documents.profile_creation,
      },
    };

    const merged = mergeConsentConfig(networkDefault, brandOverride);

    expect(merged.documents.privacy).toBe(brandPrivacyDoc);
    expect(merged.documents.terms).toBe(termsDoc);
    expect(merged.documents.profile_creation).toBe(profileCreationDoc);
    expect(merged.actions).toBeUndefined();
  });

  it('no brand override returns default unchanged', () => {
    const merged = mergeConsentConfig(networkDefault);

    expect(merged).toBe(networkDefault);
  });

  it('brand current_version is honored over the default current_version', () => {
    const brandOverride: ConsentConfigDocument = {
      documents: {
        terms: networkDefault.documents.terms,
        privacy: brandPrivacyDoc,
        profile_creation: networkDefault.documents.profile_creation,
      },
    };

    const merged = mergeConsentConfig(networkDefault, brandOverride);

    expect(merged.documents.privacy.current_version).toBe(2);
    expect(merged.documents.terms.current_version).toBe(1);
  });
});

describe('resolveConsentConfig', () => {
  const brandOverride: ConsentConfigDocument = {
    documents: { terms: termsDoc, privacy: brandPrivacyDoc, profile_creation: profileCreationDoc },
  };
  const entries = [
    { brand: null, schema: networkDefault },
    { brand: 'acme', schema: brandOverride },
  ];
  const labels = {
    consent: {
      documents: {
        terms: { '1': { title: 'शर्तें v1' } },
        privacy: { '1': { title: 'गोपनीयता v1' }, '2': { title: 'गोपनीयता v2' } },
      },
    },
  };

  it('returns null without a network default', () => {
    expect(resolveConsentConfig([{ brand: 'acme', schema: brandOverride }], 'acme', null)).toBeNull();
  });

  it('returns the network default when there are no labels or brand entry', () => {
    expect(resolveConsentConfig(entries, null, null)).toBe(networkDefault);
    expect(resolveConsentConfig(entries, 'other', null)).toBe(networkDefault);
  });

  it('translates the network default', () => {
    const resolved = resolveConsentConfig(entries, null, labels);

    expect(resolved?.documents.terms.versions[0].title).toBe('शर्तें v1');
    expect(resolved?.documents.privacy.versions[0].title).toBe('गोपनीयता v1');
  });

  it('keeps a brand override in English', () => {
    const resolved = resolveConsentConfig(entries, 'acme', labels);

    expect(resolved?.documents.privacy).toBe(brandPrivacyDoc);
  });
});

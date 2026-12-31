import { describe, expect, it } from 'vitest';
import { parseConsentConfigDocument } from '@dpg/schemas';
import { mergeConsentConfig } from '@/hooks/use-consent-config';
import { consentRoleNouns, localizeConsentConfig } from '@/lib/consent-labels';

const statement = (s: string, version = 1) => ({
  current_version: version,
  versions: [{ version, statement: s, effective_from: '2026-01-01' }],
});
const content = (title: string, body: string, version = 2) => ({
  current_version: version,
  versions: [
    { version: 1, title, content: `${body} (old)`, effective_from: '2026-01-01' },
    { version, title, content: body, effective_from: '2026-06-01' },
  ],
});

const config = parseConsentConfigDocument({
  documents: {
    terms: content('Terms of Use', 'Full terms'),
    privacy: content('Privacy Notice', 'Full privacy'),
    profile_creation: statement('I agree to list my profile.'),
  },
  u18_documents: {
    terms: content('Terms of Use', 'Full terms'),
    privacy: content('Privacy Notice', 'Different minor privacy'),
    profile_creation: statement('As the guardian, I agree.'),
    guardian_declaration: statement('I am the guardian.'),
  },
  actions: { apply: { initiate: statement('I share with this __COUNTERPARTY__.'), accept: statement('I share back.') } },
});

const kn = {
  documents: {
    terms: { '2': { title: 'ಬಳಕೆಯ ನಿಯಮಗಳು', content: 'ಪೂರ್ಣ ನಿಯಮಗಳು' } },
    privacy: { '2': { title: 'ಗೌಪ್ಯತಾ ಸೂಚನೆ', content: 'ಪೂರ್ಣ ಗೌಪ್ಯತೆ' } },
    profile_creation: { '1': { statement: 'ನಾನು ಒಪ್ಪುತ್ತೇನೆ.' } },
  },
  u18_documents: { guardian_declaration: { '1': { statement: 'ನಾನು ಪಾಲಕ.' } } },
  actions: { apply: { initiate: { '1': { statement: 'ಈ __COUNTERPARTY__ ಜೊತೆ ಹಂಚುತ್ತೇನೆ.' } } } },
};

const current = <V extends { version: number }>(doc: { current_version: number; versions: V[] } | undefined) =>
  doc?.versions.find((v) => v.version === doc.current_version);

describe('localizeConsentConfig', () => {
  it('translates the versions that have text and leaves the rest in English', () => {
    const out = localizeConsentConfig(config, kn);
    expect(current(out.documents.terms)).toMatchObject({ title: 'ಬಳಕೆಯ ನಿಯಮಗಳು', content: 'ಪೂರ್ಣ ನಿಯಮಗಳು', version: 2 });
    expect(out.documents.terms.versions[0]?.content).toBe('Full terms (old)');
    expect(current(out.documents.profile_creation)?.statement).toBe('ನಾನು ಒಪ್ಪುತ್ತೇನೆ.');
    expect(current(out.actions?.apply?.initiate)?.statement).toBe('ಈ __COUNTERPARTY__ ಜೊತೆ ಹಂಚುತ್ತೇನೆ.');
    expect(current(out.actions?.apply?.accept)?.statement).toBe('I share back.');
    expect(out.documents.terms.current_version).toBe(2);
    expect(current(out.documents.terms)?.effective_from).toBe('2026-06-01');
  });

  it('reuses the adult translation for an under-18 document with the same English text only', () => {
    const minor = localizeConsentConfig(config, kn).u18_documents;
    expect(current(minor?.terms)?.content).toBe('ಪೂರ್ಣ ನಿಯಮಗಳು');
    expect(current(minor?.privacy)?.content).toBe('Different minor privacy');
    expect(current(minor?.guardian_declaration)?.statement).toBe('ನಾನು ಪಾಲಕ.');
    expect(current(minor?.profile_creation)?.statement).toBe('As the guardian, I agree.');
  });

  it('returns the config unchanged without labels, and a brand override stays in English', () => {
    expect(localizeConsentConfig(config, null)).toBe(config);
    const brand = parseConsentConfigDocument({
      documents: { ...config.documents, terms: content('Brand terms', 'Brand body') },
    });
    const merged = mergeConsentConfig(localizeConsentConfig(config, kn), brand);
    expect(current(merged.documents.terms)?.content).toBe('Brand body');
  });
});

describe('consentRoleNouns', () => {
  it('reads the string nouns under consent.roles', () => {
    expect(consentRoleNouns({ consent: { roles: { seeker: 'ಅರ್ಜಿದಾರ', odd: { x: 'y' } } } })).toEqual({ seeker: 'ಅರ್ಜಿದಾರ' });
  });

  it('is empty when the language has no roles or there are no labels', () => {
    expect(consentRoleNouns({ consent: { documents: {} } })).toEqual({});
    expect(consentRoleNouns(null)).toEqual({});
  });
});

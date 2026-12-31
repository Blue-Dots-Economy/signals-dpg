import { describe, expect, it } from 'vitest';
import { consentLabels, pickTranslated } from '../consent_labels';
import { parseConsentConfigDocument } from '../consent_config';

const statement = (s: string) => ({ current_version: 1, versions: [{ version: 1, statement: s, effective_from: '2026-01-01' }] });
const config = parseConsentConfigDocument({
  documents: {
    terms: {
      current_version: 2,
      versions: [
        { version: 1, title: 'Terms', content: 'Old', effective_from: '2026-01-01' },
        { version: 2, title: 'Terms', content: 'New', effective_from: '2026-06-01' },
      ],
    },
    privacy: { current_version: 1, versions: [{ version: 1, title: 'Privacy', content: 'P', effective_from: '2026-01-01' }] },
    profile_creation: statement('I agree.'),
  },
  actions: { connect: { initiate: statement('Share.'), accept: statement('Share back.') } },
});

describe('consentLabels', () => {
  it('lists every version of every document and action stage, text fields only', () => {
    expect(consentLabels(config)).toEqual({
      documents: {
        terms: { '1': { title: 'Terms', content: 'Old' }, '2': { title: 'Terms', content: 'New' } },
        privacy: { '1': { title: 'Privacy', content: 'P' } },
        profile_creation: { '1': { statement: 'I agree.' } },
      },
      actions: { connect: { initiate: { '1': { statement: 'Share.' } }, accept: { '1': { statement: 'Share back.' } } } },
    });
  });

  it('handles a brand override with only some documents', () => {
    expect(consentLabels({ documents: { privacy: config.documents.privacy } })).toEqual({
      documents: { privacy: { '1': { title: 'Privacy', content: 'P' } } },
    });
  });
});

describe('pickTranslated', () => {
  it('keeps only translations of text that exists and never fills from English', () => {
    const picked = pickTranslated(consentLabels(config), {
      documents: { terms: { '2': { content: 'ಹೊಸ', title: '  ' }, '3': { content: 'x' } }, nope: { '1': { title: 'x' } } },
      actions: { connect: { initiate: { '1': { statement: { nested: 'x' } } } } },
    });
    expect(picked).toEqual({ documents: { terms: { '2': { content: 'ಹೊಸ' } } } });
  });
});

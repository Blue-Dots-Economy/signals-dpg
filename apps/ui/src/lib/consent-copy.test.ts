import { describe, it, expect } from 'vitest';
import {
  renderConsentStatement,
  renderConsentStatementWithNoun,
  formatCounterpartyNoun,
  formatBatchCounterpartyNoun,
  CONSENT_COUNTERPARTY_PLACEHOLDER,
} from './consent-copy';

describe('formatCounterpartyNoun', () => {
  it('uses the domain id verbatim, lowercase, underscores → spaces', () => {
    expect(formatCounterpartyNoun('provider')).toBe('provider');
    expect(formatCounterpartyNoun('seeker')).toBe('seeker');
    expect(formatCounterpartyNoun('individual_tutor_weera_counsellor')).toBe(
      'individual tutor weera counsellor',
    );
  });

  it('falls back to a neutral word when no domain is known', () => {
    expect(formatCounterpartyNoun(null)).toBe('party');
    expect(formatCounterpartyNoun(undefined)).toBe('party');
    expect(formatCounterpartyNoun('')).toBe('party');
  });
});

describe('renderConsentStatement', () => {
  const initiate = `I agree to share my contact details (name, email, phone) with this ${CONSENT_COUNTERPARTY_PLACEHOLDER} if they accept my request. The request may be cancelled at any time.`;

  it('substitutes the placeholder with the counterparty noun (initiate → target)', () => {
    expect(renderConsentStatement(initiate, 'provider')).toBe(
      'I agree to share my contact details (name, email, phone) with this provider if they accept my request. The request may be cancelled at any time.',
    );
    expect(renderConsentStatement(initiate, 'seeker')).toContain(
      'with this seeker if they accept',
    );
  });

  it('substitutes every occurrence', () => {
    const two = `${CONSENT_COUNTERPARTY_PLACEHOLDER} and ${CONSENT_COUNTERPARTY_PLACEHOLDER}`;
    expect(renderConsentStatement(two, 'provider')).toBe('provider and provider');
  });

  it('leaves a statement without the placeholder unchanged (un-migrated config)', () => {
    const legacy = 'I agree to share my contact details with this seeker / provider.';
    expect(renderConsentStatement(legacy, 'provider')).toBe(legacy);
  });

  it('returns empty/falsy statements as-is', () => {
    expect(renderConsentStatement('', 'provider')).toBe('');
  });
});

describe('formatBatchCounterpartyNoun', () => {
  it('yields a single noun when every action shares one source domain', () => {
    expect(formatBatchCounterpartyNoun(['seeker', 'seeker', 'seeker'])).toBe('seeker');
  });

  it('joins the distinct nouns for a mixed batch (e.g. "seeker / provider")', () => {
    expect(formatBatchCounterpartyNoun(['seeker', 'provider', 'seeker'])).toBe(
      'seeker / provider',
    );
  });

  it('ignores null/undefined entries', () => {
    expect(formatBatchCounterpartyNoun(['provider', null, undefined, 'provider'])).toBe(
      'provider',
    );
  });

  it('falls back to the neutral noun for an empty batch', () => {
    expect(formatBatchCounterpartyNoun([])).toBe('party');
    expect(formatBatchCounterpartyNoun([null, undefined])).toBe('party');
  });
});

describe('renderConsentStatementWithNoun', () => {
  it('substitutes the placeholder with a pre-built (possibly joined) noun', () => {
    const s = `…with this ${CONSENT_COUNTERPARTY_PLACEHOLDER}.`;
    expect(renderConsentStatementWithNoun(s, 'seeker / provider')).toBe(
      '…with this seeker / provider.',
    );
  });
});

describe('translated role nouns', () => {
  const roles = { seeker: 'ಅರ್ಜಿದಾರ', provider: 'ಉದ್ಯೋಗದಾತ' };

  it('uses the translated noun for a domain that has one, the domain id otherwise', () => {
    expect(formatCounterpartyNoun('seeker', roles)).toBe('ಅರ್ಜಿದಾರ');
    expect(formatCounterpartyNoun('service_provider', roles)).toBe('service provider');
    expect(formatCounterpartyNoun(null, roles)).toBe('party');
  });

  it('puts the translated noun into the statement', () => {
    expect(renderConsentStatement(`ಈ ${CONSENT_COUNTERPARTY_PLACEHOLDER} ಜೊತೆ ಹಂಚುತ್ತೇನೆ.`, 'provider', roles)).toBe(
      'ಈ ಉದ್ಯೋಗದಾತ ಜೊತೆ ಹಂಚುತ್ತೇನೆ.',
    );
  });

  it('translates each noun of a mixed batch', () => {
    expect(formatBatchCounterpartyNoun(['seeker', 'provider', 'service_provider'], roles)).toBe(
      'ಅರ್ಜಿದಾರ / ಉದ್ಯೋಗದಾತ / service provider',
    );
  });
});

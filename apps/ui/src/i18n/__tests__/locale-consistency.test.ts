import { describe, it, expect } from 'vitest';

const locales = import.meta.glob<Record<string, unknown>>('../locales/*.json', { eager: true, import: 'default' });

// Copy for a child's profile held by a parent or guardian (#1095). An English
// fallback in Hindi or Kannada would tell a parent something they cannot read.
const CHILD_PROFILE_KEYS = [
  'errors.minor_account',
  'errors.guardian_must_be_adult',
  'errors.owner_contact_unverified',
  'errors.subject_birth_year_mismatch',
  'errors.u18_not_allowed',
  'errors.subject_not_allowed_on_domain',
  'u18.minor_account_title',
  'u18.minor_account_desc',
  'u18.minor_account_restart',
  'profile.subject_legend',
  'profile.subject_child',
  'profile.child_confirm_desc',
  'profile.consent_recorded',
  'profile.guardian_consent_recorded',
  'u18.step_title_year',
  'u18.own_year_label',
  'u18.own_year_confirm_minor',
  'u18.own_year_confirm_yes',
  'u18.own_year_confirm_no',
];

describe('locale consistency', () => {
  // i18next runs with flat keys (`keySeparator: false`): a nested object is
  // never looked up, so its copy silently falls back to English.
  it.each(Object.entries(locales))('%s: has no nested key objects', (_path, strings) => {
    const nested = Object.entries(strings)
      .filter(([, value]) => typeof value === 'object' && value !== null)
      .map(([key]) => key);
    expect(nested).toEqual([]);
  });

  it.each(Object.entries(locales))('%s: has its own copy for a child profile', (_path, strings) => {
    for (const key of CHILD_PROFILE_KEYS) {
      expect(typeof strings[key], key).toBe('string');
    }
  });

  // A child's own session (#1111): every key its screens use is in en.json,
  // the source the other locales are translated from.
  it("en.json has every key the minor-session screens use", () => {
    const sources = import.meta.glob<string>(
      [
        '../../components/auth/minor-signup/*.tsx',
        '../../components/auth/guardian-code-host.tsx',
        '../../components/auth/user-menu.tsx',
        '../../components/forms/own-birth-year-field.tsx',
        '../../pages/child-home.tsx',
        '../../pages/auth/who-is-using-page.tsx',
        '../../pages/auth/minor-sessions-off-page.tsx',
      ],
      { eager: true, query: '?raw', import: 'default' },
    );
    const en = locales['../locales/en.json'] ?? {};
    const used = Object.values(sources).flatMap((src) =>
      [...src.matchAll(/\bt\(\s*'([a-z0-9_]+(?:\.[a-z0-9_]+)+)'/g)].map((m) => m[1]),
    );
    expect(used.length).toBeGreaterThan(20);
    expect(used.filter((key) => key !== undefined && !(key in en))).toEqual([]);
  });
});

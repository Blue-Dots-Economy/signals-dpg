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
];

describe('locale consistency', () => {
  it.each(Object.entries(locales))('%s: has its own copy for a child profile', (_path, strings) => {
    for (const key of CHILD_PROFILE_KEYS) {
      expect(typeof strings[key], key).toBe('string');
    }
  });
});

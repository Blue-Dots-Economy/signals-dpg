import { describe, it, expect } from 'vitest';
import { ageFromProfiles, handoverDue, type SubjectProfile } from '../hand_over_profiles';

const NOW = new Date('2026-12-23T00:00:00Z');
const profile = (subject_birth_year: number | null): SubjectProfile => ({
  item_id: 'i',
  item_network: 'n',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  subject_birth_year,
});

describe('handoverDue', () => {
  it('is due once every profile says the subject is past the minor age', () => {
    expect(handoverDue([profile(2007)], NOW)).toBe(true);
    expect(handoverDue([profile(2007), profile(2006)], NOW)).toBe(true);
  });

  it('is not due while any profile is still a minor’s (18 counts as a minor)', () => {
    expect(handoverDue([profile(2008)], NOW)).toBe(false);
    expect(handoverDue([profile(2007), profile(2010)], NOW)).toBe(false);
  });

  it('is not due without profiles or without a birth year', () => {
    expect(handoverDue([], NOW)).toBe(false);
    expect(handoverDue([profile(null)], NOW)).toBe(false);
    expect(handoverDue([profile(2000), profile(null)], NOW)).toBe(false);
  });
});

describe('ageFromProfiles', () => {
  it('uses the youngest birth year', () => {
    expect(ageFromProfiles([profile(2006), profile(2007)], NOW)).toBe(19);
  });

  it('is null without a birth year', () => {
    expect(ageFromProfiles([profile(null)], NOW)).toBeNull();
    expect(ageFromProfiles([], NOW)).toBeNull();
  });
});

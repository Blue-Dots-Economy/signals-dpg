import { describe, expect, it } from 'vitest';
import { isMinorBirthYear, isMinorProfile, minorBirthYearFloor, notMinorProfile, tallyWards } from '../minor_profile';

const NOW = new Date('2026-06-01T00:00:00Z');

describe('isMinorProfile', () => {
  it('is false when the owner is the subject (no birth year)', () => {
    expect(isMinorProfile({ subject_birth_year: null }, NOW)).toBe(false);
  });

  it('is true for a subject 18 or younger by year, the fail-closed rule', () => {
    expect(isMinorProfile({ subject_birth_year: 2012 }, NOW)).toBe(true);
    expect(isMinorProfile({ subject_birth_year: 2008 }, NOW)).toBe(true);
  });

  it('is false once the year difference is over 18', () => {
    expect(isMinorProfile({ subject_birth_year: 2007 }, NOW)).toBe(false);
  });
});

describe('isMinorBirthYear / minorBirthYearFloor', () => {
  it('agree on the boundary', () => {
    expect(minorBirthYearFloor(NOW)).toBe(2008);
    expect(isMinorBirthYear(2008, NOW)).toBe(true);
    expect(isMinorBirthYear(2007, NOW)).toBe(false);
  });
});

describe('notMinorProfile', () => {
  it('filters on subject_birth_year', () => {
    const names = new Set<string>();
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as { name?: unknown; queryChunks?: unknown[] };
      if (typeof n.name === 'string') names.add(n.name);
      n.queryChunks?.forEach(walk);
    };
    walk(notMinorProfile());
    expect(names.has('subject_birth_year')).toBe(true);
  });
});

describe('tallyWards', () => {
  const GUARDIAN_CONTACT = 'c-guardian';

  it('countWards counts children, not profiles', () => {
    // One own-phone child with three linked profiles, and two more unlinked on the child's phone.
    expect(
      tallyWards({
        guardianContactId: GUARDIAN_CONTACT,
        children: [{ id: 'i-asha', subjectContactId: 'c-asha' }],
        profiles: [
          { subjectContactId: 'c-asha', subjectIdentityId: 'i-asha' },
          { subjectContactId: 'c-asha', subjectIdentityId: 'i-asha' },
          { subjectContactId: 'c-asha', subjectIdentityId: 'i-asha' },
          { subjectContactId: 'c-asha', subjectIdentityId: null },
          { subjectContactId: 'c-asha', subjectIdentityId: null },
        ],
      }),
    ).toBe(1);
  });

  it('siblings on a shared phone count as two', () => {
    expect(
      tallyWards({
        guardianContactId: GUARDIAN_CONTACT,
        children: [
          { id: 'i-asha', subjectContactId: GUARDIAN_CONTACT },
          { id: 'i-ravi', subjectContactId: GUARDIAN_CONTACT },
        ],
        profiles: [
          { subjectContactId: GUARDIAN_CONTACT, subjectIdentityId: 'i-asha' },
          { subjectContactId: GUARDIAN_CONTACT, subjectIdentityId: 'i-ravi' },
        ],
      }),
    ).toBe(2);
  });

  it('counts unlinked profiles once per distinct subject contact, and each profile with no subject row', () => {
    expect(
      tallyWards({
        guardianContactId: GUARDIAN_CONTACT,
        children: [],
        profiles: [
          { subjectContactId: GUARDIAN_CONTACT, subjectIdentityId: null },
          { subjectContactId: GUARDIAN_CONTACT, subjectIdentityId: null },
          { subjectContactId: 'c-own', subjectIdentityId: null },
          { subjectContactId: null, subjectIdentityId: null },
          { subjectContactId: null, subjectIdentityId: null },
        ],
      }),
    ).toBe(4);
  });

  it("does not count unlinked profiles on a shared phone as the shared-phone child's", () => {
    // The guardian's contact cannot say which sibling an unlinked profile is for.
    expect(
      tallyWards({
        guardianContactId: GUARDIAN_CONTACT,
        children: [{ id: 'i-asha', subjectContactId: GUARDIAN_CONTACT }],
        profiles: [{ subjectContactId: GUARDIAN_CONTACT, subjectIdentityId: null }],
      }),
    ).toBe(2);
  });
});

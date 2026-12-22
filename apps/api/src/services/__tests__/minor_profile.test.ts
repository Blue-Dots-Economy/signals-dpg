import { describe, expect, it } from 'vitest';
import { isMinorBirthYear, isMinorProfile, minorBirthYearFloor, notMinorProfile } from '../minor_profile';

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

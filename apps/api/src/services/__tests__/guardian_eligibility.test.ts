import { describe, expect, it } from 'vitest';
import { GUARDIAN_BACKFILL_ACTOR, isEligibleGuardian } from '../guardian_eligibility';

describe('isEligibleGuardian', () => {
  it('accepts an adult by stored age', () => {
    expect(isEligibleGuardian({ age: 40, createdBy: 'account:x' })).toBe(true);
  });

  it('refuses a minor by stored age, whoever created the account', () => {
    expect(isEligibleGuardian({ age: 15, createdBy: 'account:x' })).toBe(false);
    expect(isEligibleGuardian({ age: 15, createdBy: GUARDIAN_BACKFILL_ACTOR })).toBe(false);
  });

  it('refuses an account with no age unless the guardian backfill created it', () => {
    expect(isEligibleGuardian({ age: null, createdBy: 'account:x' })).toBe(false);
    expect(isEligibleGuardian({ age: null, createdBy: GUARDIAN_BACKFILL_ACTOR })).toBe(true);
  });

  it('refuses a missing account', () => {
    expect(isEligibleGuardian(null)).toBe(false);
  });
});

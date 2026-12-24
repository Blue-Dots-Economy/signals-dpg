import { describe, expect, it } from 'vitest';
import { GUARDIAN_BACKFILL_ACTOR, isEligibleGuardian } from '../guardian_eligibility';

const account = (age: number | null, createdBy = 'account:x', hasAdultDeclaration = false) => ({
  age,
  createdBy,
  hasAdultDeclaration,
});

describe('isEligibleGuardian', () => {
  it('accepts an adult by stored age', () => {
    expect(isEligibleGuardian(account(40))).toBe(true);
  });

  it('refuses a minor by stored age, whoever created the account and whatever was declared', () => {
    expect(isEligibleGuardian(account(15))).toBe(false);
    expect(isEligibleGuardian(account(15, GUARDIAN_BACKFILL_ACTOR))).toBe(false);
    expect(isEligibleGuardian(account(15, 'account:x', true))).toBe(false);
  });

  it('refuses an account with no age unless the guardian backfill created it', () => {
    expect(isEligibleGuardian(account(null))).toBe(false);
    expect(isEligibleGuardian(account(null, GUARDIAN_BACKFILL_ACTOR))).toBe(true);
  });

  it('unknown age with adult_declaration is eligible', () => {
    expect(isEligibleGuardian(account(null, 'account:x', true))).toBe(true);
  });

  it('unknown age without it is not', () => {
    expect(isEligibleGuardian(account(null, 'account:x', false))).toBe(false);
  });

  it('refuses a missing account', () => {
    expect(isEligibleGuardian(null)).toBe(false);
  });
});

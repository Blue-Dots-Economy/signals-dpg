import { describe, it, expect } from 'vitest';
import { U18ProfileConsentVerifyBodySchema, U18ProfilePrecreateVerifyBodySchema } from '../u18_consent';

describe('U18 item-scoped consent bodies', () => {
  const itemRef = {
    network: 'yellow_dot',
    item_domain: 'student',
    item_type: 'profile_1.0',
    item_id: '3f6f1b52-2a6f-4d2a-9d1a-1b0a9c7e5d21',
  };

  it('requires a uuid item_id plus a 6-char otp on the verify body', () => {
    expect(U18ProfileConsentVerifyBodySchema.safeParse({ ...itemRef, otp: '123456' }).success).toBe(
      true,
    );
    expect(
      U18ProfileConsentVerifyBodySchema.safeParse({ ...itemRef, item_id: 'nope', otp: '123456' })
        .success,
    ).toBe(false);
    expect(U18ProfileConsentVerifyBodySchema.safeParse(itemRef).success).toBe(false);
  });

  it('pre-create verify carries no item_id (the item does not exist yet)', () => {
    const result = U18ProfilePrecreateVerifyBodySchema.safeParse({
      network: 'yellow_dot',
      item_domain: 'student',
      subject_birth_year: 2014,
      otp: '123456',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect('item_id' in result.data).toBe(false);
    }
  });

  it("pre-create needs the subject's birth year (the caller is the guardian)", () => {
    expect(
      U18ProfilePrecreateVerifyBodySchema.safeParse({ network: 'yellow_dot', item_domain: 'student', otp: '123456' })
        .success,
    ).toBe(false);
  });
});

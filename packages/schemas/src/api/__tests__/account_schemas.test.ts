import { describe, expect, it } from 'vitest';
import { AccountRead, AccountSummary } from '../account_schemas';

const summary = {
  account_id: '018f0000-0000-7000-8000-000000000001',
  terms_accepted: true,
  contact_verified: false,
  held_items: [],
};

describe('AccountRead', () => {
  it('accepts the full account summary', () => {
    expect(AccountRead.parse(summary)).toEqual(summary);
  });

  it("accepts a child session's read, which has no account flags", () => {
    const { terms_accepted: _t, contact_verified: _c, ...childView } = summary;
    expect(AccountRead.safeParse(childView).success).toBe(true);
    expect(AccountSummary.safeParse(childView).success).toBe(false);
  });

  it('still types the flags when they are present', () => {
    expect(AccountRead.safeParse({ ...summary, terms_accepted: 'yes' }).success).toBe(false);
  });
});

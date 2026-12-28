import { describe, it, expect, vi } from 'vitest';

vi.mock('@dpg/auth', () => ({ getPiiKey: () => Buffer.alloc(32, 7) }));

import { userRef } from '../user_ref.js';

describe('userRef', () => {
  it('is stable for a user and differs between users', () => {
    expect(userRef('user-1')).toBe(userRef('user-1'));
    expect(userRef('user-1')).not.toBe(userRef('user-2'));
  });

  it('never contains the user id and is base64url', () => {
    const ref = userRef('user-1');
    expect(ref).not.toContain('user-1');
    expect(ref).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

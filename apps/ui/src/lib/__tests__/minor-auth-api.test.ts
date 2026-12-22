import { describe, it, expect, vi, beforeEach } from 'vitest';

const post = vi.fn();
const get = vi.fn();
vi.mock('../api-client', () => ({ createApiClient: () => ({ post, get }) }));

const setCsrfToken = vi.fn();
vi.mock('../bff-session', () => ({ setCsrfToken: (t: string) => setCsrfToken(t) }));

const { startMinorSignup, confirmMinorSignupGuardian, listSignInIdentities, selectSignInIdentity } = await import(
  '../auth-api'
);

beforeEach(() => {
  post.mockReset();
  get.mockReset();
  setCsrfToken.mockReset();
});

describe('minor sign-up client', () => {
  it('starts the sign-up with normalised contacts', async () => {
    post.mockResolvedValue({ data: { shared: false, guardian_sent_to: '+91******3210' } });
    const res = await startMinorSignup({
      minor: { phoneNumber: '9876543211' },
      minorName: ' Asha ',
      minorBirthYear: 2012,
      guardian: { email: ' Parent@Example.com ' },
      network: 'blue_dot',
      domain: 'seeker',
    });
    expect(post).toHaveBeenCalledWith('/api/v1/auth/minor-signup', {
      minor: { phone: '+919876543211' },
      minor_name: 'Asha',
      minor_birth_year: 2012,
      guardian: { email: 'parent@example.com' },
      network: 'blue_dot',
      domain: 'seeker',
    });
    expect(res).toEqual({ shared: false, guardianSentTo: '+91******3210' });
  });

  it('confirms the guardian with the code, or only the adult confirmation', async () => {
    post.mockResolvedValue({ data: { next: 'login', login_hint: '+919876543211' } });
    expect(await confirmMinorSignupGuardian({ otp: '123456' })).toEqual({ loginHint: '+919876543211' });
    expect(post).toHaveBeenLastCalledWith('/api/v1/auth/minor-signup/guardian', { otp: '123456' });
    await confirmMinorSignupGuardian({ adultConfirmed: true });
    expect(post).toHaveBeenLastCalledWith('/api/v1/auth/minor-signup/guardian', { adult_confirmed: true });
  });
});

describe('who is using the app', () => {
  it('lists the identities of this sign-in', async () => {
    const identities = [{ identity_id: 'g', kind: 'guardian', label: 'Ravi' }];
    get.mockResolvedValue({ data: { identities } });
    expect(await listSignInIdentities()).toEqual(identities);
    expect(get).toHaveBeenCalledWith('/api/v1/auth/identities');
  });

  it('binds the choice and keeps the rotated CSRF token', async () => {
    post.mockResolvedValue({ data: { identity_id: 'c', csrf_token: 'new-token' } });
    await selectSignInIdentity('c');
    expect(post).toHaveBeenCalledWith('/api/v1/auth/identities/select', { identity_id: 'c' });
    expect(setCsrfToken).toHaveBeenCalledWith('new-token');
  });
});

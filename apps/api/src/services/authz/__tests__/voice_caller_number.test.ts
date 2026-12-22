import { describe, it, expect, vi, beforeEach } from 'vitest';

const { contacts } = vi.hoisted(() => ({ contacts: new Map<string, { phone: string | null }>() }));

vi.mock('@/config', () => ({ authConfig: { phone_countries: ['IN'] } }));
vi.mock('@/services/accounts/account_store', () => ({
  readContact: vi.fn(async (id: string) => contacts.get(id) ?? null),
}));

import { resolveVoiceCallerNumber } from '../voice_caller_number.js';

const ACCOUNT = '0b6f5c43-6a4a-4d5e-9f0f-2d1c3b4a5e6f';

beforeEach(() => contacts.clear());

describe('resolveVoiceCallerNumber', () => {
  it('reads phone_number from the body', async () => {
    expect(await resolveVoiceCallerNumber({ body: { phone_number: '+919876543210' }, query: undefined })).toEqual({
      ok: true,
      phone: '+919876543210',
    });
  });

  it('reads phone_number from the query', async () => {
    expect(await resolveVoiceCallerNumber({ body: undefined, query: { phone_number: '+919876543210' } })).toEqual({
      ok: true,
      phone: '+919876543210',
    });
  });

  it("reads the acting_as_user_id account's phone", async () => {
    contacts.set(ACCOUNT, { phone: '+919876543211' });
    expect(await resolveVoiceCallerNumber({ body: { acting_as_user_id: ACCOUNT }, query: undefined })).toEqual({
      ok: true,
      phone: '+919876543211',
    });
  });

  it('prefers acting_as_user_id over a named phone_number', async () => {
    contacts.set(ACCOUNT, { phone: '+919876543211' });
    const got = await resolveVoiceCallerNumber({
      body: { acting_as_user_id: ACCOUNT, phone_number: '+919876543210' },
      query: undefined,
    });
    expect(got).toEqual({ ok: true, phone: '+919876543211' });
  });

  it.each([
    ['no number at all', { body: { email: 'a@b.co' }, query: undefined }],
    ['an unknown account', { body: { acting_as_user_id: ACCOUNT }, query: undefined }],
    ['a malformed account id', { body: { acting_as_user_id: 'nope' }, query: undefined }],
    ['an invalid number', { body: { phone_number: '12' }, query: undefined }],
    ['a body that is not an object', { body: 'x', query: 'y' }],
  ])('refuses %s with VOICE_CALLER_NUMBER_MISSING', async (_name, request) => {
    const got = await resolveVoiceCallerNumber(request);
    expect(got).toMatchObject({ ok: false, refusal: { status: 403, code: 'VOICE_CALLER_NUMBER_MISSING' } });
  });
});

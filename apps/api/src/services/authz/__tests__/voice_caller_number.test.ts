import { describe, it, expect, vi, beforeEach } from 'vitest';

const { contacts } = vi.hoisted(() => ({ contacts: new Map<string, { phone: string | null }>() }));

vi.mock('@/config', () => ({ authConfig: { phone_countries: ['IN'] } }));
vi.mock('@/services/accounts/account_store', () => ({
  readContact: vi.fn(async (id: string) => contacts.get(id) ?? null),
}));

import { resolveVoiceCallerNumber } from '../voice_caller_number.js';

const ACCOUNT = '0b6f5c43-6a4a-4d5e-9f0f-2d1c3b4a5e6f';
const OTHER = '1c7f6d54-7b5b-4e6f-8a1a-3e2d4c5b6f7a';
const PARTICIPANT = '/api/v1/admin/participant';
const PERFORM = '/api/v1/action/perform';

const req = (method: string, url: string, body: unknown, query: unknown = {}) => ({
  method,
  routeOptions: { url },
  body,
  query,
});

beforeEach(() => {
  contacts.clear();
  contacts.set(ACCOUNT, { phone: '+919876543211' });
  contacts.set(OTHER, { phone: '+919876543299' });
});

const AMBIGUOUS = { ok: false, refusal: { status: 403, code: 'VOICE_CALLER_NUMBER_AMBIGUOUS' } };
const MISSING = { ok: false, refusal: { status: 403, code: 'VOICE_CALLER_NUMBER_MISSING' } };

describe('resolveVoiceCallerNumber', () => {
  describe('POST /admin/participant', () => {
    it('reads phone_number from the body', async () => {
      expect(await resolveVoiceCallerNumber(req('POST', PARTICIPANT, { phone_number: '+919876543210' }))).toEqual({
        ok: true,
        phone: '+919876543210',
      });
    });

    it('refuses a phone_number in the query, which the handler does not read', async () => {
      const got = await resolveVoiceCallerNumber(
        req('POST', PARTICIPANT, { phone_number: '+919876543210' }, { phone_number: '+919876543299' }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });

    it('refuses the same phone_number in both places too', async () => {
      const got = await resolveVoiceCallerNumber(
        req('POST', PARTICIPANT, { phone_number: '+919876543210' }, { phone_number: '+919876543210' }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });

    it.each([
      ['the body', { phone_number: '+919876543210', acting_as_user_id: ACCOUNT }, {}],
      ['the query', { phone_number: '+919876543210' }, { acting_as_user_id: ACCOUNT }],
    ])('refuses acting_as_user_id in %s', async (_where, body, query) => {
      expect(await resolveVoiceCallerNumber(req('POST', PARTICIPANT, body, query))).toMatchObject(AMBIGUOUS);
    });
  });

  describe('GET /admin/participant', () => {
    it('reads phone_number from the query', async () => {
      expect(await resolveVoiceCallerNumber(req('GET', PARTICIPANT, undefined, { phone_number: '+919876543210' }))).toEqual({
        ok: true,
        phone: '+919876543210',
      });
    });

    it('reads a HEAD lookup like a GET', async () => {
      expect(await resolveVoiceCallerNumber(req('HEAD', PARTICIPANT, undefined, { phone_number: '+919876543210' }))).toEqual({
        ok: true,
        phone: '+919876543210',
      });
    });

    it('refuses a phone_number in the body, which the handler does not read', async () => {
      const got = await resolveVoiceCallerNumber(
        req('GET', PARTICIPANT, { phone_number: '+919876543299' }, { phone_number: '+919876543210' }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });

    it('refuses acting_as_user_id in the query', async () => {
      const got = await resolveVoiceCallerNumber(
        req('GET', PARTICIPANT, undefined, { phone_number: '+919876543210', acting_as_user_id: ACCOUNT }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });
  });

  describe('raw query string', () => {
    const withRaw = (method: string, url: string, rawUrl: string, body: unknown, query: unknown) => ({
      ...req(method, url, body, query),
      raw: { url: rawUrl },
    });

    it('refuses an identifying key the query schema dropped', async () => {
      const got = await resolveVoiceCallerNumber(
        withRaw('GET', PARTICIPANT, `${PARTICIPANT}?phone_number=%2B919876543210&acting_as_user_id=${ACCOUNT}`, undefined, {
          phone_number: '+919876543210',
        }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });

    it('refuses the query field given twice', async () => {
      const got = await resolveVoiceCallerNumber(
        withRaw('GET', PARTICIPANT, `${PARTICIPANT}?phone_number=%2B919876543210&phone_number=%2B919876543299`, undefined, {
          phone_number: '+919876543210',
        }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });

    it('accepts the one expected query field', async () => {
      const got = await resolveVoiceCallerNumber(
        withRaw('GET', PARTICIPANT, `${PARTICIPANT}?phone_number=%2B919876543210`, undefined, { phone_number: '+919876543210' }),
      );
      expect(got).toEqual({ ok: true, phone: '+919876543210' });
    });

    it('refuses a body-read route with the field in the raw query', async () => {
      const got = await resolveVoiceCallerNumber(
        withRaw('POST', PERFORM, `${PERFORM}?acting_as_user_id=${OTHER}`, { acting_as_user_id: ACCOUNT }, {}),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });
  });

  describe('POST /action/perform', () => {
    it("reads the body's acting_as_user_id account's phone", async () => {
      expect(await resolveVoiceCallerNumber(req('POST', PERFORM, { acting_as_user_id: ACCOUNT }))).toEqual({
        ok: true,
        phone: '+919876543211',
      });
    });

    it('refuses an acting_as_user_id in the query, which the handler does not read', async () => {
      const got = await resolveVoiceCallerNumber(
        req('POST', PERFORM, { acting_as_user_id: ACCOUNT }, { acting_as_user_id: OTHER }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });

    it('refuses a query acting_as_user_id that differs from a body phone_number', async () => {
      const got = await resolveVoiceCallerNumber(
        req('POST', PERFORM, { phone_number: '+919876543211' }, { acting_as_user_id: OTHER }),
      );
      expect(got).toMatchObject(AMBIGUOUS);
    });

    it.each([
      ['the body', { acting_as_user_id: ACCOUNT, phone_number: '+919876543299' }, {}],
      ['the query', { acting_as_user_id: ACCOUNT }, { phone_number: '+919876543211' }],
    ])('refuses a phone_number in %s, which the handler does not read', async (_where, body, query) => {
      expect(await resolveVoiceCallerNumber(req('POST', PERFORM, body, query))).toMatchObject(AMBIGUOUS);
    });

    it('does not take a body phone_number as the caller', async () => {
      expect(await resolveVoiceCallerNumber(req('POST', PERFORM, {}, {}))).toMatchObject(MISSING);
    });
  });

  it.each([
    ['no number at all', req('POST', PARTICIPANT, { email: 'a@b.co' })],
    ['an unknown account', req('POST', PERFORM, { acting_as_user_id: '2d8a7e65-8c6c-4f70-9b2b-4f3e5d6c7b8a' })],
    ['a malformed account id', req('POST', PERFORM, { acting_as_user_id: 'nope' })],
    ['an account with no phone', req('POST', PERFORM, { acting_as_user_id: ACCOUNT })],
    ['an invalid number', req('POST', PARTICIPANT, { phone_number: '12' })],
    ['a body that is not an object', req('POST', PARTICIPANT, 'x', 'y')],
    ['a route with no known source', req('POST', '/api/v1/items', { phone_number: '+919876543210' })],
  ])('refuses %s with VOICE_CALLER_NUMBER_MISSING', async (name, request) => {
    if (name === 'an account with no phone') contacts.set(ACCOUNT, { phone: null });
    expect(await resolveVoiceCallerNumber(request)).toMatchObject(MISSING);
  });
});

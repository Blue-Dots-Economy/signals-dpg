import { describe, it, expect, vi } from 'vitest';
import * as bffSession from './bff-session';
import type { TFunction } from 'i18next';
import { AxiosError, CanceledError } from 'axios';
import { apiErrorMessage, isReadableServerMessage, readApiError } from './api-error';

const t = ((key: string, def?: string) => def ?? key) as unknown as TFunction;

function httpError(status: number, data: unknown) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

describe('readApiError', () => {
  it('reads status, code, message and per-field messages', () => {
    const info = readApiError(
      httpError(400, { error: 'INVALID_ITEM_STATE', message: 'x', fields: { phone: 'bad', n: 3 } }),
    );
    expect(info).toEqual({
      status: 400,
      code: 'INVALID_ITEM_STATE',
      message: 'x',
      fields: { phone: 'bad' },
      network: false,
    });
  });

  it('reads a problem body: the upper-case code and the item_state pointers in errors[]', () => {
    const info = readApiError(
      httpError(422, {
        type: 'https://x/invalid_item_state',
        code: 'invalid_item_state',
        error: 'INVALID_ITEM_STATE',
        message: 'Item state is invalid',
        errors: [
          { code: 'invalid', pointer: '/item_state/phone', detail: 'bad phone' },
          { code: 'invalid', pointer: '/item_state/address/city', detail: 'too short' },
          { code: 'profile_exists', item_id: 'i-1' },
        ],
      }),
    );
    expect(info).toMatchObject({
      status: 422,
      code: 'INVALID_ITEM_STATE',
      fields: { phone: 'bad phone', 'address.city': 'too short' },
    });
  });

  it('skips errors[] entries that do not name an item_state field', () => {
    const info = readApiError(
      httpError(422, {
        code: 'invalid_item_state',
        errors: [
          null,
          'phone is bad',
          { pointer: '/item_state/phone' },
          { pointer: 7, detail: 'not a pointer' },
          { pointer: '/consent/version', detail: 'outside the form' },
          { pointer: '/item_state/name', detail: 'too short' },
        ],
      }),
    );
    expect(info.fields).toEqual({ name: 'too short' });
  });

  it('leaves fields unset when no errors[] entry names an item_state field', () => {
    const info = readApiError(
      httpError(422, { code: 'invalid_item_state', errors: [{ pointer: '/consent', detail: 'x' }] }),
    );
    expect(info.fields).toBeUndefined();
  });

  it('prefers a code-shaped snake_case code over a plain-word error', () => {
    expect(readApiError(httpError(403, { code: 'account_paused', error: 'Forbidden' })).code).toBe('ACCOUNT_PAUSED');
  });

  it('keeps the plain-word error when the code is not code-shaped', () => {
    expect(readApiError(httpError(403, { code: 'denied', error: 'Forbidden' })).code).toBe('Forbidden');
  });

  it('upper-cases a single-word code when there is no error at all', () => {
    expect(readApiError(httpError(404, { code: 'missing' })).code).toBe('MISSING');
  });

  it('upper-cases a snake_case code when the problem body has no error alias', () => {
    expect(readApiError(httpError(412, { code: 'version_mismatch', message: 'm' })).code).toBe('VERSION_MISMATCH');
  });

  it('turns a Fastify request-schema message into fields', () => {
    const info = readApiError(
      httpError(400, { message: 'body/guardianEmail Invalid email, body/name Too small' }),
    );
    expect(info.fields).toEqual({ guardianEmail: 'Invalid email', name: 'Too small' });
  });

  it('does not call a cancelled request a connection problem', () => {
    expect(readApiError(new CanceledError()).network).toBe(false);
    expect(readApiError(new AxiosError('canceled', 'ERR_CANCELED')).network).toBe(false);
  });

  it('flags a request that never reached the server', () => {
    expect(readApiError(new AxiosError('Network Error', 'ERR_NETWORK')).network).toBe(true);
    expect(readApiError(new TypeError('Failed to fetch')).network).toBe(true);
    expect(readApiError(new Error('boom')).network).toBe(false);
  });
});

describe('readApiError — the code (readCode)', () => {
  const codeOf = (data: unknown) => readApiError(httpError(403, data)).code;

  it('takes a code-shaped `error` over `code`', () => {
    expect(codeOf({ error: 'GUARDIAN_OTP_REQUIRED', code: 'guardian_otp_required' })).toBe('GUARDIAN_OTP_REQUIRED');
    expect(codeOf({ error: 'MINOR_ACCOUNT', code: 'other_code' })).toBe('MINOR_ACCOUNT');
  });

  it('upper-cases a problem `code` when `error` is not a code', () => {
    expect(codeOf({ code: 'minor_account', error: 'Forbidden' })).toBe('MINOR_ACCOUNT');
    expect(codeOf({ code: 'identity_choice_required' })).toBe('IDENTITY_CHOICE_REQUIRED');
  });

  it('keeps a readable `error` over a `code` that is not code-shaped', () => {
    expect(codeOf({ code: 'not a code', error: 'Forbidden' })).toBe('Forbidden');
  });

  it('falls back to `error` when there is no code at all', () => {
    expect(codeOf({ error: 'Forbidden' })).toBe('Forbidden');
    expect(codeOf({})).toBeUndefined();
  });
});

describe('apiErrorMessage', () => {
  it('says the session ended only when this browser held one', () => {
    const spy = vi.spyOn(bffSession, 'getCsrfToken');
    spy.mockReturnValue('csrf');
    expect(apiErrorMessage(httpError(401, {}), t)).toMatch(/session has ended/);
    spy.mockReturnValue(null);
    expect(apiErrorMessage(httpError(401, {}), t, 'Could not send the code.')).toBe('Could not send the code.');
    spy.mockRestore();
  });

  it('never returns raw axios, HTTP or JSON text', () => {
    expect(apiErrorMessage(httpError(403, 'Forbidden'), t)).toBe("You don't have permission to do this.");
    expect(apiErrorMessage(httpError(429, {}), t)).toMatch(/^Too many attempts/);
    expect(apiErrorMessage(httpError(502, '<html>'), t)).toMatch(/on our side/);
    expect(apiErrorMessage(httpError(400, { message: '{"a":1}' }), t, 'Fallback.')).toBe('Fallback.');
    expect(apiErrorMessage(httpError(422, { message: 'ACTION_NOT_ALLOWED' }), t, 'Fallback.')).toBe('Fallback.');
  });

  it('keeps a readable 4xx sentence from the server', () => {
    expect(apiErrorMessage(httpError(409, { message: 'This profile is retired.' }), t)).toBe(
      'This profile is retired.',
    );
  });
});

describe('apiErrorMessage — child-profile codes (#1095)', () => {
  it.each([
    ['MINOR_ACCOUNT', 403, /parent or guardian must sign in/],
    ['GUARDIAN_MUST_BE_ADULT', 409, /only an adult can confirm/i],
    ['OWNER_CONTACT_UNVERIFIED', 409, /verified phone number or email/],
    ['SUBJECT_BIRTH_YEAR_MISMATCH', 409, /year of birth changed/],
    ['U18_NOT_ALLOWED', 400, /created by their parent or guardian/],
    ['SUBJECT_NOT_ALLOWED_ON_DOMAIN', 400, /cannot create a child's profile for this role/],
  ])('%s gets its own plain message, not the status copy', (code, status, expected) => {
    expect(apiErrorMessage(httpError(status, { error: code, message: 'RAW' }), t)).toMatch(expected);
  });

  it('reads the code from `code` when `error` is a reason phrase (sign-in refusals)', () => {
    const err = httpError(403, { code: 'MINOR_ACCOUNT', error: 'Forbidden', message: 'RAW' });
    expect(readApiError(err).code).toBe('MINOR_ACCOUNT');
    expect(apiErrorMessage(err, t)).toMatch(/parent or guardian must sign in/);
  });
});

describe('apiErrorMessage — a minor\'s own session (#1111)', () => {
  it.each([
    ['WARD_LIMIT_REACHED', /most children/],
    ['CHILD_NAME_TAKEN', /already has a child with this name/],
    ['MINOR_SIGNUP_PENDING', /where you started it/],
    ['MINOR_SIGNUP_EXPIRED', /start again/],
    ['MINOR_SESSIONS_DISABLED', /18 or under/],
    ['GUARDIAN_OTP_INVALID', /code/],
    ['SESSION_SCOPE_NOT_ALLOWED', /ask your parent or guardian/i],
  ])('%s has its own copy', (code, copy) => {
    expect(apiErrorMessage(httpError(409, { error: code }), t)).toMatch(copy);
  });

  it('never says "under 18"', () => {
    for (const code of ['MINOR_SESSIONS_DISABLED', 'NOT_A_MINOR', 'USE_MINOR_SIGNUP']) {
      expect(apiErrorMessage(httpError(403, { error: code }), t)).not.toMatch(/under 18/i);
    }
  });
});

describe('isReadableServerMessage', () => {
  it('rejects validator output and HTTP text', () => {
    expect(isReadableServerMessage('must match pattern "^[0-9]{10}$"')).toBe(false);
    expect(isReadableServerMessage('Invalid item_state: phone: x')).toBe(false);
    expect(isReadableServerMessage('HTTP error 500')).toBe(false);
    expect(isReadableServerMessage('header_mismatch')).toBe(false);
    expect(isReadableServerMessage('That code has expired')).toBe(true);
  });
});


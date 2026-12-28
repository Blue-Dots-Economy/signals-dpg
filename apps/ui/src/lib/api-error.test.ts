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

describe('isReadableServerMessage', () => {
  it('rejects validator output and HTTP text', () => {
    expect(isReadableServerMessage('must match pattern "^[0-9]{10}$"')).toBe(false);
    expect(isReadableServerMessage('Invalid item_state: phone: x')).toBe(false);
    expect(isReadableServerMessage('HTTP error 500')).toBe(false);
    expect(isReadableServerMessage('header_mismatch')).toBe(false);
    expect(isReadableServerMessage('That code has expired')).toBe(true);
  });
});


describe('apiErrorMessage, actions on another exchange\'s record', () => {
  const locales = import.meta.glob<Record<string, string>>('../i18n/locales/*.json', { eager: true, import: 'default' });
  const en = locales['../i18n/locales/en.json']!;
  const fromLocale = ((key: string) => en[key] ?? key) as unknown as TFunction;
  const codes = [
    ['EXCHANGE_NOT_ADMITTED', 'errors.exchange_not_admitted'],
    ['ITEM_NOT_AVAILABLE', 'errors.item_not_available'],
    ['EXCHANGE_ROUTE_REQUIRED', 'errors.exchange_route_required'],
    ['EXCHANGE_ACTIONS_DISABLED', 'errors.exchange_actions_disabled'],
    ['EXCHANGE_ACTION_NOT_LOCAL', 'errors.exchange_action_not_local'],
    ['ACTION_ID_CONFLICT', 'errors.action_id_conflict'],
  ] as const;

  it.each(codes)('%s gets its own message, whatever the server wrote', (code, key) => {
    const err = httpError(409, { error: code, message: 'raw server text that must not show' });
    expect(apiErrorMessage(err, fromLocale)).toBe(en[key]);
    expect(en[key]).toBeTruthy();
  });

  it.each(['en', 'hi', 'kn'])('%s has a message for every code', (locale) => {
    const strings = locales[`../i18n/locales/${locale}.json`]!;
    for (const [, key] of codes) expect(strings[key], key).toBeTruthy();
  });

  it('keeps the usual handling for other codes from the holding exchange', () => {
    const err = httpError(409, { error: 'ACTION_LIMIT_REACHED', message: 'A request is already open.' });
    expect(apiErrorMessage(err, t)).toBe('A request is already open.');
  });
});

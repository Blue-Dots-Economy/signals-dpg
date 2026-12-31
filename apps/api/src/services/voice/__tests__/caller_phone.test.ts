import { describe, expect, it, vi } from 'vitest';

vi.mock('@/config', () => ({ authConfig: { phone_countries: ['IN'] } }));
const { readCallerPhone, readCallId } = await import('../caller_phone');

const PHONE = '+919876543210';
const get = (query: unknown, header?: string) =>
  readCallerPhone({ method: 'GET', headers: header === undefined ? {} : { 'x-caller-phone': header }, query });
const post = (body: unknown, header?: string) =>
  readCallerPhone({ method: 'POST', headers: header === undefined ? {} : { 'x-caller-phone': header }, query: {}, body });

describe('readCallerPhone', () => {
  it.each([PHONE, '919876543210', ' 919876543210', '+91 98765 43210'])('reads %j from the header or the field', (raw) => {
    const read = { ok: true, phone: PHONE };
    expect(get({}, raw)).toEqual(read);
    expect(get({ caller_phone: raw })).toEqual(read);
    expect(post({ caller_phone: raw })).toEqual(read);
  });

  it('reads a number a bot sent as JSON digits', () => {
    expect(post({ caller_phone: 919876543210 })).toEqual({ ok: true, phone: PHONE });
  });

  it('takes both places when they agree, and refuses two numbers', () => {
    expect(post({ caller_phone: '919876543210' }, PHONE)).toEqual({ ok: true, phone: PHONE });
    expect(post({ caller_phone: '+919876543211' }, PHONE)).toEqual({ ok: false, code: 'CALLER_PHONE_CONFLICT' });
  });

  it.each([undefined, null, {}, { caller_phone: '' }, { caller_phone: null }])('needs a number (%j)', (body) => {
    expect(post(body)).toEqual({ ok: false, code: 'CALLER_PHONE_REQUIRED' });
  });

  // 6581234567 is an Indian mobile without its code, and a Singapore number with one.
  it.each(['9876543210', '6581234567', 'unknown', '{{caller}}', [PHONE, PHONE], { a: 1 }])('refuses %j', (raw) => {
    expect(post({ caller_phone: raw })).toEqual({ ok: false, code: 'CALLER_PHONE_INVALID' });
  });

  it('refuses a good number beside one it cannot read', () => {
    expect(post({ caller_phone: 'unknown' }, PHONE)).toEqual({ ok: false, code: 'CALLER_PHONE_INVALID' });
  });
});

describe('readCallId', () => {
  const read = (headers: Record<string, string>, body: unknown = {}) => readCallId({ method: 'POST', headers, query: {}, body });

  it('takes the header first, then the field', () => {
    expect(read({ 'x-call-id': 'a' }, { call_id: 'b' })).toBe('a');
    expect(read({}, { call_id: 'b' })).toBe('b');
  });

  it('leaves out one it cannot use', () => {
    expect(read({})).toBeUndefined();
    expect(read({}, { call_id: 'has spaces' })).toBeUndefined();
    expect(read({}, { call_id: 42 })).toBeUndefined();
  });
});

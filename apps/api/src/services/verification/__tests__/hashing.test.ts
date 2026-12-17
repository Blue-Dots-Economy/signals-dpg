import { describe, expect, it } from 'vitest';
import { computeVerificationFields, hashField, normaliseValue } from '../hashing.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');
const PHONE = { type: 'string', pattern: '^\\+[1-9][0-9]{9,14}$' };

describe('normaliseValue (rules version 1)', () => {
  it.each([
    ['text: trims, collapses spaces, lowercases', '  Ganga   Devi ', { type: 'string' }, 'ganga devi'],
    ['phone: digits only with country code', '+91 98450-12345', PHONE, '919845012345'],
    ['phone: a bare 10-digit number gains the default code', '98450 12345', PHONE, '919845012345'],
    ['email: trims and lowercases', ' Ganga.D@Gmail.com', { type: 'string', format: 'email' }, 'ganga.d@gmail.com'],
    ['dropdown: unchanged', 'ITI', { type: 'string', enum: ['ITI', 'Diploma'] }, 'ITI'],
  ])('%s', (_label, value, schema, expected) => {
    expect(normaliseValue(value, schema, 1)).toBe(expected);
  });

  it('sorts a multi-select', () => {
    const schema = { type: 'array', items: { type: 'string', enum: ['Welding', 'Electrician'] } };
    expect(normaliseValue(['Welding', 'Electrician'], schema, 1)).toBe(normaliseValue(['Electrician', 'Welding'], schema, 1));
  });

  it('orders object keys so a location re-saved in another key order matches', () => {
    expect(normaliseValue({ lng: 77.1, lat: 15.4, label: 'Dharwad' }, { type: 'object' }, 1)).toBe(
      normaliseValue({ label: 'Dharwad', lat: 15.4, lng: 77.1 }, { type: 'object' }, 1)
    );
  });

  it('refuses an unknown rules version', () => {
    expect(() => normaliseValue('x', {}, 2)).toThrow(/normalisation version 2/);
  });
});

describe('hashField', () => {
  it('depends on the key and on the field name', () => {
    const base = hashField('name', 'ganga devi', KEY);
    expect(hashField('name', 'ganga devi', KEY)).toBe(base);
    expect(hashField('name', 'ganga devi', OTHER_KEY)).not.toBe(base);
    expect(hashField('display_name', 'ganga devi', KEY)).not.toBe(base);
  });
});

describe('computeVerificationFields', () => {
  const properties = {
    name: { type: 'string' },
    phone: PHONE,
    qualification: { type: 'string', enum: ['ITI', 'Graduate'] },
    iti_trade: { type: 'string', 'x-show-if': { qualification: ['ITI'] } },
    email: { type: 'string', format: 'email' },
    languages: { type: 'array', items: { type: 'string' } },
  };
  const settings = {
    enabled: true as const,
    level: 'verification' as const,
    bulk_upload_confirmation: 'mandatory' as const,
    fields: { required: ['name', 'phone', 'qualification', 'iti_trade'], optional: ['email', 'languages'] },
  };
  const compute = (state: Record<string, unknown>) =>
    computeVerificationFields({ state, properties, fields: settings.fields, key: KEY, normalisationVersion: 1 });

  it('signs every required field and only the filled optional ones', () => {
    const result = compute({ name: 'Ganga', phone: '+919845012345', qualification: 'ITI', iti_trade: 'Welder', email: 'g@x.in', languages: [] });
    expect(result.missingRequired).toEqual([]);
    expect(Object.keys(result.attributes).sort()).toEqual(['email', 'iti_trade', 'name', 'phone', 'qualification']);
    expect(result.attributes.email.required).toBe(false);
    expect(result.attributes.name.required).toBe(true);
  });

  it('skips a hidden follow-up field, even with a stale stored value', () => {
    const result = compute({ name: 'Ganga', phone: '+919845012345', qualification: 'Graduate', iti_trade: 'Welder' });
    expect(result.missingRequired).toEqual([]);
    expect(result.attributes).not.toHaveProperty('iti_trade');
  });

  it('reports a visible empty required field and signs nothing', () => {
    const result = compute({ name: 'Ganga', phone: '', qualification: 'Graduate' });
    expect(result.missingRequired).toEqual(['phone']);
    expect(result.attributes).toEqual({});
  });

  it('gives the same hashes for formatting-only differences', () => {
    const a = compute({ name: 'Ganga Devi', phone: '+919845012345', qualification: 'Graduate' });
    const b = compute({ name: ' ganga   devi ', phone: '98450 12345', qualification: 'Graduate' });
    expect(b.attributes).toEqual(a.attributes);
  });
});

import { describe, expect, it } from 'vitest';
import { planContactLinks } from '../profile_contacts';

const manager = [{ role: 'hiring_manager', phone: 'hmPhone', email: 'hmEmail' }];
const phoneOnly = [{ role: 'hiring_manager', phone: 'hmPhone' }];
const emailOnly = [{ role: 'contact_person', email: 'cpEmail' }];

describe('planContactLinks', () => {
  it('keeps an E.164 phone', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '+919812345678' }, {})).toEqual([
      { role: 'hiring_manager', phone: '+919812345678' },
    ]);
  });

  it('normalises a spaced ten-digit phone the way normalizeE164Phone does', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '98123 45678' }, {})).toEqual([
      { role: 'hiring_manager', phone: '+919812345678' },
    ]);
  });

  it('drops a phone that does not normalise', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '12345' }, {})).toEqual([]);
  });

  it('drops empty, absent and non-string values', () => {
    expect(planContactLinks(manager, {}, {})).toEqual([]);
    expect(planContactLinks(manager, { hmPhone: '', hmEmail: '  ' }, {})).toEqual([]);
    expect(planContactLinks(manager, { hmPhone: 9812345678, hmEmail: null }, {})).toEqual([]);
  });

  it('trims and lower-cases an email and drops one that is not an email', () => {
    expect(planContactLinks(emailOnly, { cpEmail: '  Asha@Example.COM ' }, {})).toEqual([
      { role: 'contact_person', email: 'asha@example.com' },
    ]);
    expect(planContactLinks(emailOnly, { cpEmail: 'not-an-email' }, {})).toEqual([]);
  });

  it('plans one link carrying both values for an entry with phone and email', () => {
    expect(
      planContactLinks(manager, { hmPhone: '+919812345678', hmEmail: 'hm@example.com' }, {}),
    ).toEqual([{ role: 'hiring_manager', phone: '+919812345678', email: 'hm@example.com' }]);
  });

  it('keeps the valid half when the other half is invalid', () => {
    expect(planContactLinks(manager, { hmPhone: 'abc', hmEmail: 'hm@example.com' }, {})).toEqual([
      { role: 'hiring_manager', email: 'hm@example.com' },
    ]);
  });

  it('drops an entry whose phone is the owner phone, even written differently', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '98123 45678' }, { phone: '+919812345678' })).toEqual([]);
  });

  it('drops an entry whose email is the owner email, ignoring case', () => {
    expect(planContactLinks(emailOnly, { cpEmail: 'Owner@Example.com' }, { email: 'owner@example.com' })).toEqual([]);
  });

  it('drops the whole entry when either value is the owner, so the owner gets no second contact', () => {
    expect(
      planContactLinks(manager, { hmPhone: '+919812345678', hmEmail: 'other@example.com' }, { phone: '+919812345678' }),
    ).toEqual([]);
  });

  it('plans each entry under its own role', () => {
    const entries = [...phoneOnly, ...emailOnly];
    expect(planContactLinks(entries, { hmPhone: '+919812345678', cpEmail: 'cp@example.com' }, {})).toEqual([
      { role: 'hiring_manager', phone: '+919812345678' },
      { role: 'contact_person', email: 'cp@example.com' },
    ]);
  });
});

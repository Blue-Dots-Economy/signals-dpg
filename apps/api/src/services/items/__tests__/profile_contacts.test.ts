import { describe, expect, it } from 'vitest';
import { planContactLinks } from '../profile_contacts';

const manager = [{ role: 'hiring_manager', phone: 'hmPhone', email: 'hmEmail' }];
const phoneOnly = [{ role: 'hiring_manager', phone: 'hmPhone' }];
const emailOnly = [{ role: 'contact_person', email: 'cpEmail' }];

describe('planContactLinks', () => {
  it('keeps an E.164 phone', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '+919812345678' })).toEqual({
      links: [{ role: 'hiring_manager', phone: '+919812345678' }],
      skipped: 0,
    });
  });

  it('normalises a spaced ten-digit phone the way normalizeE164Phone does', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '98123 45678' }).links).toEqual([
      { role: 'hiring_manager', phone: '+919812345678' },
    ]);
  });

  it('drops a phone that does not normalise and counts it as skipped', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '12345' })).toEqual({ links: [], skipped: 1 });
  });

  it('skips an eight-digit phone that normalises but cannot be looked up', () => {
    expect(planContactLinks(phoneOnly, { hmPhone: '+12345678' })).toEqual({ links: [], skipped: 1 });
  });

  it('drops empty and absent values without counting them', () => {
    expect(planContactLinks(manager, {})).toEqual({ links: [], skipped: 0 });
    expect(planContactLinks(manager, { hmPhone: '', hmEmail: '  ', })).toEqual({ links: [], skipped: 0 });
    expect(planContactLinks(manager, { hmPhone: null, hmEmail: undefined })).toEqual({ links: [], skipped: 0 });
  });

  it('counts a non-string value as skipped', () => {
    expect(planContactLinks(manager, { hmPhone: 9812345678, hmEmail: true })).toEqual({ links: [], skipped: 2 });
  });

  it('trims and lower-cases an email and skips one that is not an email', () => {
    expect(planContactLinks(emailOnly, { cpEmail: '  Asha@Example.COM ' }).links).toEqual([
      { role: 'contact_person', email: 'asha@example.com' },
    ]);
    expect(planContactLinks(emailOnly, { cpEmail: 'not-an-email' })).toEqual({ links: [], skipped: 1 });
  });

  it('plans one link carrying both values for an entry with phone and email', () => {
    expect(planContactLinks(manager, { hmPhone: '+919812345678', hmEmail: 'hm@example.com' }).links).toEqual([
      { role: 'hiring_manager', phone: '+919812345678', email: 'hm@example.com' },
    ]);
  });

  it('keeps the valid half when the other half is invalid, and counts the invalid half', () => {
    expect(planContactLinks(manager, { hmPhone: 'abc', hmEmail: 'hm@example.com' })).toEqual({
      links: [{ role: 'hiring_manager', email: 'hm@example.com' }],
      skipped: 1,
    });
  });

  it('carries the trimmed name, and leaves it out when blank, not text or not declared', () => {
    const withName = [{ role: 'hiring_manager', phone: 'hmPhone', name: 'hmName' }];
    const phone = '+919812345678';
    expect(planContactLinks(withName, { hmPhone: phone, hmName: '  Asha Rao ' }).links).toEqual([
      { role: 'hiring_manager', phone, name: 'Asha Rao' },
    ]);
    for (const hmName of ['  ', 42, undefined]) {
      expect(planContactLinks(withName, { hmPhone: phone, hmName })).toEqual({
        links: [{ role: 'hiring_manager', phone }],
        skipped: 0,
      });
    }
    expect(planContactLinks(phoneOnly, { hmPhone: phone, hmName: 'Asha' }).links).toEqual([
      { role: 'hiring_manager', phone },
    ]);
  });

  it('plans each entry under its own role', () => {
    const entries = [...phoneOnly, ...emailOnly];
    expect(planContactLinks(entries, { hmPhone: '+919812345678', cpEmail: 'cp@example.com' }).links).toEqual([
      { role: 'hiring_manager', phone: '+919812345678' },
      { role: 'contact_person', email: 'cp@example.com' },
    ]);
  });
});

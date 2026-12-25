import { describe, it, expect, vi } from 'vitest';
import {
  resolveContact,
  resolveNameFallbackField,
  type DomainContactContext,
} from '../contact_fields.js';

const log = { warn: vi.fn() };
const ctxBlueSeeker: DomainContactContext = {
  network: 'blue_dot', domain: 'seeker', itemType: 'profile_1.0',
  contactFields: { name: 'name', phone: 'phone' }, // no email mapping (account-only)
  nameFallbackField: 'name',
};

describe('resolveContact — canonical contact block (#521)', () => {
  it('resolves from item_state (profile) when present — source "item"', () => {
    const out = resolveContact(
      { name: 'Asha', phone: '+9190', gender: 'F' },
      { name: 'acct', email: 'a@x.com', phone: '+9100' },
      ['name', 'phone'], ctxBlueSeeker, log,
    );
    expect(out).toEqual({
      name: { value: 'Asha', source: 'item' },
      phone: { value: '+9190', source: 'item' },
    });
  });

  it('treats a non-string mapped item_state value as absent (guards the strict contact.value) → account fallback', () => {
    const out = resolveContact(
      { name: { first: 'Asha' }, phone: 12345 } as unknown as Record<string, unknown>,
      { name: 'Account Name', email: 'a@x.com', phone: '+9100' },
      ['name', 'phone'], ctxBlueSeeker, log,
    );
    expect(out).toEqual({
      name: { value: 'Account Name', source: 'user' },
      phone: { value: '+9100', source: 'user' },
    });
    // never leaks a non-string profile value into contact.value
    expect(typeof out.name?.value).toBe('string');
    expect(typeof out.phone?.value).toBe('string');
  });

  it('falls back to the account when the canonical field is missing/empty in item_state', () => {
    const out = resolveContact(
      { name: 'Asha', phone: '' }, // phone empty, no email field in blue_dot seeker
      { name: 'acct', email: 'a@x.com', phone: '+9100' },
      ['email', 'phone'], ctxBlueSeeker, log,
    );
    expect(out).toEqual({
      email: { value: 'a@x.com', source: 'user' },
      phone: { value: '+9100', source: 'user' },
    });
  });

  it('resolves {value:null, source:null} when absent in both item_state and account', () => {
    const out = resolveContact(
      { name: 'Asha' },
      { name: 'acct', email: null, phone: null },
      ['email'], ctxBlueSeeker, log,
    );
    expect(out).toEqual({ email: { value: null, source: null } });
  });

  it('returns only the requested subset', () => {
    const out = resolveContact(
      { name: 'Asha', phone: '+9190' },
      { name: 'acct', email: 'a@x.com', phone: '+9100' },
      ['phone'], ctxBlueSeeker, log,
    );
    expect(Object.keys(out)).toEqual(['phone']);
  });

  it('profile wins when the canonical value exists in both item_state and account', () => {
    const out = resolveContact(
      { name: 'Asha' },
      { name: 'Account Name', email: null, phone: null },
      ['name'], ctxBlueSeeker, log,
    );
    expect(out).toEqual({ name: { value: 'Asha', source: 'item' } });
  });

  it('resolves name via nameFallbackField when contact_fields.name is unset', () => {
    const ctx: DomainContactContext = { ...ctxBlueSeeker, contactFields: {}, nameFallbackField: 'beneficiary_name' };
    const out = resolveContact(
      { beneficiary_name: 'Meena' }, { name: 'acct', email: null, phone: null }, ['name'], ctx, log,
    );
    expect(out).toEqual({ name: { value: 'Meena', source: 'item' } });
  });

  it('warns when a requested phone/email canonical field has no mapping (PII-free)', () => {
    log.warn.mockClear();
    const ctx: DomainContactContext = { ...ctxBlueSeeker, contactFields: {} };
    resolveContact({}, { name: null, email: null, phone: null }, ['phone'], ctx, log);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [obj] = log.warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(obj).not.toHaveProperty('value');
    expect(JSON.stringify(obj)).not.toMatch(/\+?\d{5,}/); // no phone-shaped value leaked
  });

  it('does not warn for name (has a default fallback, not a hard mapping requirement)', () => {
    log.warn.mockClear();
    const ctx: DomainContactContext = { network: 'blue_dot', domain: 'seeker', itemType: 'profile_1.0' };
    resolveContact({}, { name: null, email: null, phone: null }, ['name'], ctx, log);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('resolveContact — mapping-anomaly observability (#521 review)', () => {
  it('does NOT warn when a mapped field is absent (normal optional-unfilled data)', () => {
    log.warn.mockClear();
    const ctx: DomainContactContext = {
      network: 'blue_dot', domain: 'seeker', itemType: 'profile_1.0',
      contactFields: { name: 'renamed_name' }, // key the item happens to lack
    };
    const out = resolveContact({ name: 'Asha' }, { name: 'Acct', email: null, phone: null }, ['name'], ctx, log);
    expect(out.name).toEqual({ value: 'Acct', source: 'user' });
    // an absent key is indistinguishable from a blank optional field → no per-row noise
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('warns when a mapped field holds a non-string value (schema/data-type mismatch)', () => {
    log.warn.mockClear();
    const ctx: DomainContactContext = {
      network: 'blue_dot', domain: 'seeker', itemType: 'profile_1.0',
      contactFields: { phone: 'phone' },
    };
    const out = resolveContact(
      { phone: 12345 } as unknown as Record<string, unknown>,
      { name: null, email: null, phone: '+9100' },
      ['phone'], ctx, log,
    );
    expect(out.phone).toEqual({ value: '+9100', source: 'user' });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      operation: 'participant.decrypt.contact_map_type_mismatch',
      mapped_to: 'phone',
      value_type: 'number',
    });
  });

  it('does NOT warn when the mapped field is present but empty (normal data)', () => {
    log.warn.mockClear();
    const ctx: DomainContactContext = {
      network: 'blue_dot', domain: 'seeker', itemType: 'profile_1.0',
      contactFields: { phone: 'phone' },
    };
    resolveContact({ phone: '' }, { name: null, email: null, phone: '+9100' }, ['phone'], ctx, log);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('resolveNameFallbackField (#521 review)', () => {
  it('prefers the item-type display_name_field', () => {
    const cfg = { item_schemas: { 'profile_1.0': { display_name_field: 'beneficiary_name' } }, card: { title_field: 'card_title' } };
    expect(resolveNameFallbackField(cfg, 'profile_1.0')).toBe('beneficiary_name');
  });
  it('falls back to card.title_field when display_name_field is unset/non-string', () => {
    const cfg = { item_schemas: { 'profile_1.0': {} }, card: { title_field: 'card_title' } };
    expect(resolveNameFallbackField(cfg, 'profile_1.0')).toBe('card_title');
  });
  it('returns undefined when neither is set', () => {
    expect(resolveNameFallbackField({ item_schemas: {}, card: {} }, 'profile_1.0')).toBeUndefined();
    expect(resolveNameFallbackField(undefined, 'profile_1.0')).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { fieldStates, planEdit, planSave, reviewFields, type Attributes } from '../field_state.js';

const FIELDS = { required: ['name', 'dob', 'phone', 'address'], optional: ['email'] };
const CURRENT = {
  name: { hash: 'h-name', required: true },
  dob: { hash: 'h-dob', required: true },
  phone: { hash: 'h-phone', required: true },
  address: { hash: 'h-address', required: true },
  email: { hash: 'h-email', required: false },
};
const NOW = '2026-12-24T10:00:00.000Z';
const none = new Set<string>();

function hashes(...fields: Array<keyof typeof CURRENT>): Record<string, string> {
  return Object.fromEntries(fields.map((f) => [f, CURRENT[f].hash]));
}

function ticked(...fields: Array<keyof typeof CURRENT>): Attributes {
  return Object.fromEntries(
    fields.map((f) => [f, { ...CURRENT[f], valid: true, verified_by: 'org-0', verified_at: '2026-12-01T00:00:00.000Z' }]),
  );
}

function save(attributes: Attributes, verify?: Record<string, string>, revoke?: string[], current: Record<string, { hash: string; required: boolean }> = CURRENT) {
  return planSave({ fields: FIELDS, hidden: none, current, attributes, verify, revoke, actingOrgId: 'org-1', now: NOW });
}

function ok(plan: ReturnType<typeof planSave>) {
  if (!plan.ok) throw new Error(`expected a plan, got ${plan.error}`);
  return plan;
}

describe('fieldStates and reviewFields', () => {
  it('labels each visible field from its entry and whether it is filled', () => {
    const attributes = { ...ticked('name'), dob: { ...CURRENT.dob, valid: false, verified_by: 'org-0', verified_at: NOW } };
    const states = fieldStates({ fields: FIELDS, hidden: new Set(['address']), filled: new Set(['name', 'dob', 'email']), attributes });
    expect(states).toEqual({
      name: { state: 'verified', required: true },
      dob: { state: 'check_again', required: true },
      phone: { state: 'not_added', required: true },
      email: { state: 'not_checked', required: false },
    });
    expect(reviewFields(states)).toEqual(['dob', 'email']);
  });
});

describe('planSave (design 3.1 examples)', () => {
  it('1: all five ticked on a new profile is Verified and changed', () => {
    const plan = ok(save({}, hashes('name', 'dob', 'phone', 'address', 'email')));
    expect(plan).toMatchObject({ verified: true, changed: true, reviewFields: [] });
    expect(Object.keys(plan.signedAttributes).sort()).toEqual(['address', 'dob', 'email', 'name', 'phone']);
    expect(plan.attributes.name).toEqual({ hash: 'h-name', required: true, valid: true, verified_by: 'org-1', verified_at: NOW });
  });

  it('2: part-way stays Pending with the rest left to check', () => {
    const plan = ok(save({}, hashes('name', 'dob')));
    expect(plan).toMatchObject({ verified: false, changed: true, reviewFields: ['address', 'email', 'phone'] });
  });

  it('3: finishing the required fields makes it Verified', () => {
    const plan = ok(save(ticked('name', 'dob'), hashes('phone', 'address')));
    expect(plan).toMatchObject({ verified: true, changed: true, reviewFields: ['email'] });
    expect(plan.attributes.name?.verified_by).toBe('org-0');
  });

  it('4: revoking an optional field keeps it Verified, changed', () => {
    const plan = ok(save(ticked('name', 'dob', 'phone', 'address', 'email'), undefined, ['email']));
    expect(plan).toMatchObject({ verified: true, changed: true, reviewFields: ['email'] });
    expect(plan.attributes.email).toBeUndefined();
  });

  it('5: revoking a required field makes it Pending', () => {
    const plan = ok(save(ticked('name', 'dob', 'phone', 'address'), undefined, ['phone']));
    expect(plan).toMatchObject({ verified: false, changed: true });
  });

  it('6: verify two and revoke one in one save', () => {
    const plan = ok(save(ticked('name', 'dob', 'address'), hashes('email', 'phone'), ['address']));
    expect(plan).toMatchObject({ verified: false, changed: true, reviewFields: ['address'] });
    expect(Object.keys(plan.signedAttributes).sort()).toEqual(['dob', 'email', 'name', 'phone']);
  });

  it('re-sending a tick that stands changes nothing', () => {
    const before = ticked('name', 'dob', 'phone', 'address');
    const plan = ok(save(before, hashes('name')));
    expect(plan.changed).toBe(false);
    expect(plan.attributes.name).toEqual(before.name);
  });

  it('a revoke of a field with no entry is ignored', () => {
    expect(ok(save(ticked('name'), undefined, ['email']))).toMatchObject({ changed: false, dirty: false });
  });

  it('a revoke of a check-again entry deletes it: written, nothing to sign', () => {
    const attributes = { ...ticked('name'), email: { hash: 'h-old', required: false, valid: false, verified_by: 'org-0', verified_at: NOW } };
    const plan = ok(save(attributes, undefined, ['email']));
    expect(plan).toMatchObject({ dirty: true, changed: false });
    expect(plan.attributes.email).toBeUndefined();
    expect(fieldStates({ fields: FIELDS, hidden: none, filled: new Set(Object.keys(CURRENT)), attributes: plan.attributes }).email?.state).toBe('not_checked');
  });

  it('takes required from today\'s config, without counting it as a change to sign', () => {
    const current = { ...CURRENT, email: { hash: 'h-email', required: true } };
    const plan = ok(save(ticked('name', 'email'), hashes('name'), undefined, current));
    expect(plan).toMatchObject({ dirty: true, changed: false });
    expect(plan.attributes.email?.required).toBe(true);
    expect(plan.signedAttributes.email).toEqual({ hash: 'h-email', required: true });
  });

  it('drops entries of fields no longer shown, filled or configured, without counting it as a change', () => {
    const current = { name: CURRENT.name, dob: CURRENT.dob, phone: CURRENT.phone, address: CURRENT.address };
    const plan = ok(save({ ...ticked('name', 'email'), gone: { hash: 'h', required: false, valid: true, verified_by: 'org-0', verified_at: NOW } }, hashes('name'), undefined, current));
    expect(plan).toMatchObject({ dirty: true, changed: false });
    expect(Object.keys(plan.attributes)).toEqual(['name']);
  });

  it('re-ticking a check-again field makes it stand again with a new tick', () => {
    const attributes = { ...ticked('name', 'dob', 'phone', 'address'), email: { hash: 'h-old', required: false, valid: false, verified_by: 'org-0', verified_at: NOW } };
    const plan = ok(save(attributes, hashes('email')));
    expect(plan.attributes.email).toMatchObject({ hash: 'h-email', valid: true, verified_by: 'org-1' });
    expect(plan.changed).toBe(true);
  });

  it('with neither list, ticks every filled field (v1 meaning)', () => {
    const current = { name: CURRENT.name, dob: CURRENT.dob, phone: CURRENT.phone };
    const plan = ok(save({}, undefined, undefined, current));
    expect(plan).toMatchObject({ verified: false, changed: true });
    expect(Object.keys(plan.attributes).sort()).toEqual(['dob', 'name', 'phone']);
  });

  it('refuses a field in both lists, and a field that is not a verification field', () => {
    expect(save({}, hashes('name'), ['name'])).toMatchObject({ ok: false, status: 400, error: 'INVALID_REQUEST' });
    expect(save({}, { gender: 'x' })).toMatchObject({ ok: false, status: 400, error: 'INVALID_REQUEST' });
  });

  it('refuses a field to verify that has no value', () => {
    const current = { name: CURRENT.name };
    expect(save({}, { phone: 'h-phone' }, undefined, current)).toMatchObject({ ok: false, status: 422, error: 'MISSING_VALUE', changed_fields: ['phone'] });
  });

  it('refuses the whole save when a hash differs from the current value', () => {
    expect(save({}, { name: 'h-name', dob: 'h-stale' })).toMatchObject({ ok: false, status: 409, error: 'DETAILS_CHANGED', changed_fields: ['dob'] });
  });
});

describe('planEdit', () => {
  const hashOf = (field: string) => `new-${field}`;

  it('marks an edited entry as no longer standing and flags a required one', () => {
    const plan = planEdit({ attributes: ticked('name', 'email'), touched: new Set(['name']), hidden: none, filled: new Set(['name', 'email']), hashOf });
    expect(plan).toMatchObject({ dirty: true, requiredLost: true });
    expect(plan.attributes.name?.valid).toBe(false);
    expect(plan.attributes.email?.valid).toBe(true);
  });

  it('removes a cleared entry and a hidden one, and only a cleared required one is lost', () => {
    const plan = planEdit({ attributes: ticked('name', 'dob'), touched: new Set(['dob']), hidden: new Set(['name']), filled: new Set(['name']), hashOf });
    expect(plan.attributes).toEqual({});
    expect(plan.requiredLost).toBe(true);
    const hiddenOnly = planEdit({ attributes: ticked('name'), touched: none, hidden: new Set(['name']), filled: new Set(['name']), hashOf });
    expect(hiddenOnly).toMatchObject({ dirty: true, requiredLost: false });
  });

  it('reads an entry with no valid flag, as a rollback to v1 writes, as standing', () => {
    const v1 = { name: { ...CURRENT.name, verified_by: 'org-0', verified_at: NOW }, email: { ...CURRENT.email, verified_by: 'org-0', verified_at: NOW } };
    expect(fieldStates({ fields: FIELDS, hidden: none, filled: new Set(['name', 'email']), attributes: v1 })).toMatchObject({
      name: { state: 'verified' },
      email: { state: 'verified' },
    });
    const plan = planEdit({ attributes: v1, touched: new Set(['name']), hidden: none, filled: new Set(['name', 'email']), hashOf });
    expect(plan).toMatchObject({ dirty: true, requiredLost: true });
    expect(plan.attributes.name?.valid).toBe(false);
  });

  it('leaves an untouched or same-value entry alone', () => {
    const plan = planEdit({ attributes: ticked('name'), touched: new Set(['name']), hidden: none, filled: new Set(['name']), hashOf: () => 'h-name' });
    expect(plan).toMatchObject({ dirty: false, requiredLost: false });
  });
});

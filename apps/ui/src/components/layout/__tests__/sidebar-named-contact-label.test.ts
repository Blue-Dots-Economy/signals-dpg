import { describe, it, expect } from 'vitest';
import { namedContactRoleLabel } from '../sidebar';

describe('namedContactRoleLabel', () => {
  it('names the role in words for a profile the viewer is named on', () => {
    expect(namedContactRoleLabel({ access: 'named_contact', named_contact_roles: ['hiring_manager'] })).toBe(
      'hiring manager',
    );
  });

  it('joins several roles', () => {
    expect(
      namedContactRoleLabel({ access: 'named_contact', named_contact_roles: ['hiring_manager', 'site_contact'] }),
    ).toBe('hiring manager, site contact');
  });

  it('is null for an owned profile, or one read without the marker', () => {
    expect(namedContactRoleLabel({ access: 'owner' })).toBeNull();
    expect(namedContactRoleLabel({})).toBeNull();
    expect(namedContactRoleLabel({ access: 'named_contact', named_contact_roles: [] })).toBeNull();
  });
});

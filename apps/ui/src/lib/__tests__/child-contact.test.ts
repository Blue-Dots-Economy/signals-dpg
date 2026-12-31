import { describe, expect, it } from 'vitest';
import { childContact } from '@/lib/child-contact';

const domain = { id: 'seeker', description: '', contact_fields: { name: 'who', phone: 'mobile', email: 'mail' } };
const parent = { phoneNumber: '+919876543210', email: 'Parent@example.org' };

describe('childContact', () => {
  it("sends the parent's phone when the profile uses it (shared phone)", () => {
    expect(childContact(domain, { mobile: '+919876543210' }, parent)).toEqual({ phone: '+919876543210' });
  });

  it("sends the parent's email when the profile uses it (shared email)", () => {
    expect(childContact(domain, { mail: ' parent@example.org ' }, parent)).toEqual({ email: 'parent@example.org' });
  });

  it('sends both when both are shared', () => {
    expect(childContact(domain, { mobile: '+919876543210', mail: 'parent@example.org' }, parent)).toEqual({
      phone: '+919876543210',
      email: 'parent@example.org',
    });
  });

  it("sends only the child's own phone next to the parent's email", () => {
    expect(childContact(domain, { mobile: '+919123456789', mail: 'parent@example.org' }, parent)).toEqual({
      phone: '+919123456789',
    });
  });

  it("sends only the child's own email next to the parent's phone", () => {
    expect(childContact(domain, { mobile: '+919876543210', mail: 'kid@example.org' }, parent)).toEqual({
      email: 'kid@example.org',
    });
  });

  it('sends nothing on a domain without contact_fields', () => {
    expect(childContact({ id: 'seeker', description: '' }, { mobile: '+919123456789' }, parent)).toBeUndefined();
  });

  it('leaves out empty and unusable values', () => {
    expect(childContact(domain, { mobile: '123', mail: '' }, parent)).toBeUndefined();
    expect(childContact(domain, { mobile: 42, mail: 'not-an-email' }, parent)).toBeUndefined();
  });
});

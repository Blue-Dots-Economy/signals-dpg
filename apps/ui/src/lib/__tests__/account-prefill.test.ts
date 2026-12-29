import { describe, expect, it } from 'vitest';
import type { RJSFSchema } from '@rjsf/utils';
import { accountPrefill } from '@/lib/account-prefill';

const schema: RJSFSchema = {
  type: 'object',
  properties: {
    company: { type: 'string' },
    managerName: { type: 'string' },
    managerPhone: { type: 'string' },
    managerEmail: { type: 'string' },
  },
};
const account = { name: 'Asha', phoneNumber: '+919876543210', email: 'asha@example.com' };
const contactFields = { name: 'company', phone: 'managerPhone', email: 'managerEmail' };
const named = { role: 'hiring_manager', name: 'managerName', phone: 'managerPhone', email: 'managerEmail' };

describe('accountPrefill', () => {
  it('fills the named contact, not the organisation name in contact_fields', () => {
    const domain = { id: 'provider', description: '', contact_fields: contactFields, named_contacts: [named] };
    expect(accountPrefill(domain, schema, account)).toEqual({
      managerName: 'Asha',
      managerPhone: '+919876543210',
      managerEmail: 'asha@example.com',
    });
  });

  it('leaves the name out when the named contact maps no name field', () => {
    const domain = {
      id: 'provider',
      description: '',
      contact_fields: contactFields,
      named_contacts: [{ role: 'hiring_manager', phone: 'managerPhone' }],
    };
    expect(accountPrefill(domain, schema, account)).toEqual({ managerPhone: '+919876543210' });
  });

  it('uses contact_fields when the domain names no contact', () => {
    const domain = { id: 'seeker', description: '', contact_fields: { name: 'managerName', phone: 'managerPhone' } };
    expect(accountPrefill(domain, schema, account)).toEqual({
      managerName: 'Asha',
      managerPhone: '+919876543210',
    });
  });

  it('skips values the account does not have and fields the schema does not have', () => {
    const domain = { id: 'seeker', description: '', contact_fields: { name: 'managerName', phone: 'gone', email: 'managerEmail' } };
    expect(accountPrefill(domain, schema, { ...account, name: '', email: null })).toEqual({});
  });

  it('fills nothing without a mapping', () => {
    expect(accountPrefill({ id: 'seeker', description: '' }, schema, account)).toEqual({});
    expect(accountPrefill(undefined, null, account)).toEqual({});
  });
});

import { describe, it, expect } from 'vitest';
import { getDomainNamedContacts, parseNetworkConfigDocument } from '../network_workflow.js';

function config(namedContacts?: unknown) {
  return {
    id: 'blue_dot',
    domains: [
      {
        id: 'provider',
        item_schemas: {
          'job_posting_1.0': {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
              hiringManagerPhoneNumber: { type: 'string' },
              hiringManagerEmail: { type: 'string' },
              hiringManagerName: { type: 'string' },
            },
          },
        },
        status_rules: [{ status: 'active', when: 'default' }],
        ...(namedContacts === undefined ? {} : { named_contacts: namedContacts }),
      },
    ],
  };
}

describe('network config named_contacts', () => {
  it('accepts an entry with a phone only, an email only, or both', () => {
    const entries = [
      { role: 'hiring_manager', phone: 'hiringManagerPhoneNumber' },
      { role: 'backup', email: 'hiringManagerEmail' },
      { role: 'contact_person', phone: 'hiringManagerPhoneNumber', email: 'hiringManagerEmail' },
    ];
    const cfg = parseNetworkConfigDocument(config(entries));
    expect(getDomainNamedContacts(cfg, 'blue_dot', 'provider')).toEqual(entries);
  });

  it('rejects an entry with neither phone nor email', () => {
    expect(() => parseNetworkConfigDocument(config([{ role: 'hiring_manager' }]))).toThrow();
  });

  it.each(['HiringManager', 'hiring-manager', '1st', '', '_x'])('rejects the role %j', (role) => {
    expect(() =>
      parseNetworkConfigDocument(config([{ role, phone: 'hiringManagerPhoneNumber' }])),
    ).toThrow();
  });

  it('rejects a reserved role (subject, set by the server for a minor\'s profile)', () => {
    expect(() =>
      parseNetworkConfigDocument(config([{ role: 'subject', phone: 'hiringManagerPhoneNumber' }])),
    ).toThrow(/reserved/);
  });

  it('rejects duplicate roles within a domain', () => {
    expect(() =>
      parseNetworkConfigDocument(
        config([
          { role: 'hiring_manager', phone: 'hiringManagerPhoneNumber' },
          { role: 'hiring_manager', email: 'hiringManagerEmail' },
        ]),
      ),
    ).toThrow(/duplicate/);
  });

  it('rejects a field the domain item schemas do not declare', () => {
    expect(() =>
      parseNetworkConfigDocument(config([{ role: 'hiring_manager', phone: 'managerPhone' }])),
    ).toThrow(/managerPhone/);
  });

  it('accepts the field holding the name, and rejects one the schemas do not declare', () => {
    const entry = { role: 'hiring_manager', phone: 'hiringManagerPhoneNumber', name: 'hiringManagerName' };
    const cfg = parseNetworkConfigDocument(config([entry]));
    expect(getDomainNamedContacts(cfg, 'blue_dot', 'provider')).toEqual([entry]);
    expect(() => parseNetworkConfigDocument(config([{ ...entry, name: 'managerName' }]))).toThrow(/managerName/);
  });

  it('rejects an entry with only a name', () => {
    expect(() => parseNetworkConfigDocument(config([{ role: 'hiring_manager', name: 'hiringManagerName' }]))).toThrow();
  });

  it('returns [] when the domain has no named_contacts', () => {
    const cfg = parseNetworkConfigDocument(config());
    expect(getDomainNamedContacts(cfg, 'blue_dot', 'provider')).toEqual([]);
  });

  it('returns [] for another network or an unknown domain', () => {
    const cfg = parseNetworkConfigDocument(config([{ role: 'hiring_manager', phone: 'hiringManagerPhoneNumber' }]));
    expect(getDomainNamedContacts(cfg, 'yellow_dot', 'provider')).toEqual([]);
    expect(getDomainNamedContacts(cfg, 'blue_dot', 'seeker')).toEqual([]);
  });
});

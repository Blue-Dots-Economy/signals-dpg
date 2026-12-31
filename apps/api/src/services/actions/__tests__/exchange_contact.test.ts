import { describe, it, expect, beforeEach, vi } from 'vitest';
import { decryptPiiBlob, encryptPiiBlob } from '@dpg/auth';

/**
 * Contact of an exchange action (C116, C117): read from a local item by the
 * domain's contact_fields map, sealed with this exchange's PII key at rest.
 */

const KEY = Buffer.alloc(32, 7);
const { rows } = vi.hoisted(() => ({ rows: { current: [] as unknown[] } }));

vi.mock('@dpg/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/auth')>()),
  getPiiKey: () => Buffer.alloc(32, 7),
}));
vi.mock('@api/db/postgres/drizzle_config', () => {
  const chain: Record<string, unknown> = {};
  for (const name of ['from', 'leftJoin', 'where', 'orderBy']) chain[name] = vi.fn(() => chain);
  chain.limit = vi.fn(async () => rows.current);
  return { db: { select: vi.fn(() => chain) } };
});
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => ({
    domains: [
      {
        id: 'seeker',
        contact_fields: { name: 'full_name', email: 'mail', phone: 'mobile' },
        item_schemas: {},
      },
    ],
  })),
}));

import { itemContact, sealContact, storedContact } from '../exchange_contact';

const ITEM = { item_network: 'blue_dot', item_domain: 'seeker', item_type: 'profile_1.0', item_id: 'i1' };
const log = { warn: vi.fn() };

describe('sealContact / storedContact', () => {
  beforeEach(() => {
    rows.current = [];
  });

  it('seals the contact with this exchange\'s key, never in clear', () => {
    const sealed = sealContact({ name: 'Asha', email: 'asha@example.org' });
    expect(sealed).not.toContain('Asha');
    expect(sealed).not.toContain('asha@example.org');
    expect(JSON.parse(decryptPiiBlob(sealed, KEY))).toEqual({ name: 'Asha', email: 'asha@example.org' });
  });

  it('reads back the newest stored contact, decrypted', async () => {
    rows.current = [{ blob: encryptPiiBlob(JSON.stringify({ name: 'Ravi', phone: '+911234567890' }), KEY) }];
    expect(await storedContact('a1')).toEqual({ name: 'Ravi', phone: '+911234567890' });
  });

  it('is null when no event holds a contact', async () => {
    expect(await storedContact('a1')).toBeNull();
  });

  it('refuses a stored blob that carries more than the contact keys', async () => {
    rows.current = [{ blob: encryptPiiBlob(JSON.stringify({ name: 'Ravi', aadhaar: '1234' }), KEY) }];
    await expect(storedContact('a1')).rejects.toThrow();
  });
});

describe('itemContact', () => {
  beforeEach(() => {
    rows.current = [];
    log.warn.mockClear();
  });

  it('maps the canonical keys through the domain\'s contact_fields and omits keys with no value', async () => {
    rows.current = [
      {
        item_state: { full_name: 'Asha', mail: 'asha@example.org', mobile: '  ' },
        item_private_state: '',
        user_name: null,
        user_email: null,
        user_phone: null,
      },
    ];
    expect(await itemContact(ITEM, log)).toEqual({ name: 'Asha', email: 'asha@example.org' });
  });

  it('reads private fields from the decrypted private state', async () => {
    rows.current = [
      {
        item_state: { full_name: 'Asha' },
        item_private_state: encryptPiiBlob(JSON.stringify({ mobile: '+911234567890' }), KEY),
        user_name: null,
        user_email: null,
        user_phone: null,
      },
    ];
    expect(await itemContact(ITEM, log)).toEqual({ name: 'Asha', phone: '+911234567890' });
  });

  it('falls back to the account for a field the item does not carry', async () => {
    rows.current = [
      {
        item_state: { full_name: 'Asha' },
        item_private_state: '',
        user_name: 'Account Name',
        user_email: 'account@example.org',
        user_phone: null,
      },
    ];
    expect(await itemContact(ITEM, log)).toEqual({ name: 'Asha', email: 'account@example.org' });
  });

  it('is null for a missing item and for an item with no contact value at all', async () => {
    expect(await itemContact(ITEM, log)).toBeNull();
    rows.current = [
      { item_state: {}, item_private_state: '', user_name: null, user_email: null, user_phone: null },
    ];
    expect(await itemContact(ITEM, log)).toBeNull();
  });
});

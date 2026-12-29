import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- mocks (hoisted) -------------------------------------------------------
// One shared queue: each `db.select()` chain resolves to the next queued rows,
// which keeps the drizzle builder chain (select→from→where→limit) simple to fake.
const { rowQueue, readContact, readContactValues, namedContactIds } = vi.hoisted(() => ({
  rowQueue: [] as unknown[][],
  readContact: vi.fn(),
  readContactValues: vi.fn(),
  namedContactIds: vi.fn(),
}));

vi.mock('@/services/accounts/account_store', () => ({
  readContact: (...a: unknown[]) => readContact(...a),
  readContactValues: (...a: unknown[]) => readContactValues(...a),
}));

vi.mock('@/services/authz/named_contact', () => ({
  namedContactIds: (...a: unknown[]) => namedContactIds(...a),
}));

const contactOf = (over: Partial<{ name: string | null; email: string | null; phone: string | null; phoneVerified: boolean }>) => ({
  name: null, email: null, phone: null, emailVerified: false, phoneVerified: false, ...over,
});

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve(rowQueue.shift() ?? [])),
        })),
      })),
    })),
  },
}));

vi.mock('../sms_phone', () => ({
  smsPhone: (phone: string | null, verified: boolean) => (phone && verified ? phone : undefined),
}));

vi.mock('@api/db/postgres/schema/auth', () => ({
  organization: { id: 'organization.id', name: 'organization.name' },
}));

vi.mock('@dpg/database', () => ({
  items: {
    item_state: 'items.item_state',
    item_network: 'items.item_network',
    item_id: 'items.item_id',
    item_domain: 'items.item_domain',
    item_type: 'items.item_type',
  },
}));

vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async (network: string) => {
    if (network === 'unknown_dot') throw new Error('Network "unknown_dot" is not configured.');
    return {
    domains: [
      {
        id: 'provider',
        item_schemas: {
          'profile_1.0': {
            display_name_field: network === 'purple_dot' ? 'organisation_name' : 'jobProviderName',
          },
          'no_name_1.0': {},
        },
      },
    ],
    };
  }),
}));

import { resolveProfileContacts,
  resolveOwnerEmail,
  resolveOwnerNameEmail,
  resolveOrgName,
  resolveProviderServiceName,
} from '../resolve_owner';

describe('resolveOwnerNameEmail', () => {
  beforeEach(() => {
    rowQueue.length = 0;
    readContact.mockReset();
    readContact.mockResolvedValue(null);
  });

  it('returns name + email for a known user', async () => {
    readContact.mockResolvedValue(contactOf({ name: 'Asha', email: 'a@b.com' }));
    expect(await resolveOwnerNameEmail('u1')).toEqual({ found: true, name: 'Asha', email: 'a@b.com', phone: null, phoneVerified: false });
  });

  it('returns nulls for an unknown user', async () => {
    expect(await resolveOwnerNameEmail('missing')).toEqual({ found: false, name: null, email: null, phone: null, phoneVerified: false });
  });

  it('resolveOwnerNameEmail returns null name for an account without one', async () => {
    readContact.mockResolvedValue(contactOf({ name: null, phone: '+919000000001' }));
    expect(await resolveOwnerNameEmail('u1')).toEqual({ found: true, name: null, email: null, phone: '+919000000001', phoneVerified: false });
  });

  it('folds a synthetic @no-email.local address to null (found stays true) (#592 Blocker 2)', async () => {
    readContact.mockResolvedValue(contactOf({ name: 'Asha', email: 'abc-123@no-email.local' }));
    // A phone-only account may carry a synthetic address. It is deliverable to
    // nobody, so the owner reads as no-email (found still true).
    expect(await resolveOwnerNameEmail('u1')).toEqual({ found: true, name: 'Asha', email: null, phone: null, phoneVerified: false });
  });

  it('returns the phone with whether it is verified', async () => {
    readContact.mockResolvedValue(contactOf({ name: 'Asha', phone: '+919000000001', phoneVerified: true }));
    expect(await resolveOwnerNameEmail('u1')).toMatchObject({ phone: '+919000000001', phoneVerified: true });
    readContact.mockResolvedValue(contactOf({ name: 'Asha', phone: '+919000000001', phoneVerified: false }));
    expect(await resolveOwnerNameEmail('u1')).toMatchObject({ phone: '+919000000001', phoneVerified: false });
  });
});

describe('resolveOrgName', () => {
  beforeEach(() => {
    rowQueue.length = 0;
  });

  it('returns the org display name', async () => {
    rowQueue.push([{ name: 'SkillBridge Network' }]);
    expect(await resolveOrgName('org-1')).toBe('SkillBridge Network');
  });

  it('returns null for an unknown or blank org', async () => {
    rowQueue.push([]);
    expect(await resolveOrgName('missing')).toBeNull();
    rowQueue.push([{ name: '  ' }]);
    expect(await resolveOrgName('blank')).toBeNull();
  });
});

describe('resolveOwnerEmail', () => {
  beforeEach(() => {
    readContact.mockReset();
    readContact.mockResolvedValue(null);
  });

  it('returns the email for a known user', async () => {
    readContact.mockResolvedValue(contactOf({ email: 'a@b.com' }));
    await expect(resolveOwnerEmail('u1')).resolves.toBe('a@b.com');
  });

  it('folds a synthetic @no-email.local address to null (#592 Blocker 2)', async () => {
    readContact.mockResolvedValue(contactOf({ email: 'ABC-123@No-Email.Local' })); // case-insensitive suffix
    await expect(resolveOwnerEmail('u1')).resolves.toBeNull();
  });

  it('returns null for an unknown user', async () => {
    await expect(resolveOwnerEmail('nope')).resolves.toBeNull();
  });

  it('returns null for a phone-only user with no email', async () => {
    readContact.mockResolvedValue(contactOf({ phone: '+919000000001' }));
    await expect(resolveOwnerEmail('u1')).resolves.toBeNull();
  });
});

describe('resolveProviderServiceName', () => {
  beforeEach(() => {
    rowQueue.length = 0;
  });

  const row = (state: unknown, type = 'profile_1.0') => [{ state, domain: 'provider', type }];

  it('reads the display_name_field of the blue_dot schema (jobProviderName)', async () => {
    rowQueue.push(row({ jobProviderName: 'Acme Corp' }));
    await expect(resolveProviderServiceName('i1', 'blue_dot')).resolves.toBe('Acme Corp');
  });

  it('reads the display_name_field of the purple_dot schema (organisation_name)', async () => {
    rowQueue.push(row({ organisation_name: 'Asha Rehab Centre', jobProviderName: 'ignored' }));
    await expect(resolveProviderServiceName('i1', 'purple_dot')).resolves.toBe('Asha Rehab Centre');
  });

  it('returns null when the schema declares no display_name_field', async () => {
    rowQueue.push(row({ jobProviderName: 'Acme Corp' }, 'no_name_1.0'));
    await expect(resolveProviderServiceName('i1', 'blue_dot')).resolves.toBeNull();
  });

  it('returns null instead of throwing when the network config cannot be loaded', async () => {
    rowQueue.push(row({ jobProviderName: 'Acme Corp' }));
    await expect(resolveProviderServiceName('i1', 'unknown_dot')).resolves.toBeNull();
  });

  it('returns null when the item is unknown', async () => {
    rowQueue.push([]);
    await expect(resolveProviderServiceName('missing', 'blue_dot')).resolves.toBeNull();
  });

  it('returns null when item_state has no value for the field', async () => {
    rowQueue.push(row({ somethingElse: 'x' }));
    await expect(resolveProviderServiceName('i1', 'blue_dot')).resolves.toBeNull();
  });

  it('treats a whitespace-only name as absent', async () => {
    rowQueue.push(row({ jobProviderName: '   ' }));
    await expect(resolveProviderServiceName('i1', 'blue_dot')).resolves.toBeNull();
  });

  it('ignores a non-string value', async () => {
    rowQueue.push(row({ jobProviderName: 42 }));
    await expect(resolveProviderServiceName('i1', 'blue_dot')).resolves.toBeNull();
  });

  it('returns null when item_state itself is missing', async () => {
    rowQueue.push(row(undefined));
    await expect(resolveProviderServiceName('i1', 'blue_dot')).resolves.toBeNull();
  });
});

describe('resolveProfileContacts', () => {
  it('returns each named person with the values they can be reached on, verified or not', async () => {
    namedContactIds.mockResolvedValueOnce(['c-1', 'c-2', 'c-3', 'c-4']);
    readContactValues
      .mockResolvedValueOnce({ email: 'manager@example.com', phone: '+919800000001' })
      .mockResolvedValueOnce({ email: 'abc@no-email.local', phone: '+919800000002' })
      .mockResolvedValueOnce({ email: 'abc@no-email.local', phone: null })
      .mockResolvedValueOnce(null);
    expect(await resolveProfileContacts('item-1')).toEqual([
      { contactId: 'c-1', email: 'manager@example.com', phone: '+919800000001' },
      { contactId: 'c-2', phone: '+919800000002' },
    ]);
    expect(namedContactIds).toHaveBeenCalledWith('item-1');
  });
});

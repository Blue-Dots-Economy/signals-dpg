import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import type { ItemReadRow } from '../item_list_query';

const dbState = vi.hoisted(() => ({
  inserted: [] as unknown[],
  insertFails: false,
  transactions: 0,
}));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const tx = {
    insert: () => ({
      values: async (rows: unknown) => {
        if (dbState.insertFails) throw new Error('audit insert failed');
        dbState.inserted.push(rows);
      },
    }),
  };
  return {
    db: {
      transaction: async (fn: (t: typeof tx) => Promise<void>) => {
        dbState.transactions += 1;
        await fn(tx);
      },
    },
  };
});
vi.mock('@/network_configs', () => ({ getNetworkConfigById: vi.fn() }));
vi.mock('@/services/consent/latest_consent', () => ({
  latestProfileConsent: vi.fn(async () => new Map()),
  serialiseRows: vi.fn(async (rows: Array<{ itemId: string; decision: string }>) =>
    rows.map((r) => ({ item_id: r.itemId, decision: r.decision })),
  ),
}));
vi.mock('@/services/accounts/account_store', () => ({ readContacts: vi.fn() }));
vi.mock('@/utils/item_decrypt', () => ({ decryptItemPrivate: vi.fn() }));
vi.mock('@/services/verification/records', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/verification/records')>()),
  loadCurrentRows: vi.fn(),
  settingsFor: vi.fn(),
  buildItemVerificationBlock: vi.fn(),
}));
const configState = vi.hoisted(() => ({ verificationConfig: { hash_key: 'k' as string | undefined } }));
vi.mock('@/config', () => configState);

const { buildItemReads, writeItemRevealAudit, resolveDomainContext, serialiseItem } = await import('../read_items');
const { getNetworkConfigById } = await import('@/network_configs');
const { readContacts } = await import('@/services/accounts/account_store');
const { decryptItemPrivate } = await import('@/utils/item_decrypt');
const { loadCurrentRows, settingsFor, buildItemVerificationBlock } = await import('@/services/verification/records');
const { latestProfileConsent } = await import('@/services/consent/latest_consent');

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
const OWNER = '0a6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a13';
const ITEM_A = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a11';
const ITEM_B = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a12';
const ITEM_C = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a13';
const AT = new Date('2026-12-01T10:00:00Z');

const row = (item_id: string, over: Partial<ItemReadRow> = {}): ItemReadRow => ({
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  item_id,
  item_instance_url: 'http://localhost:2742',
  item_schema_url: 'http://localhost:2742/schema/profile_1.0',
  item_state: { name: 'A***', city: 'Pune' },
  item_private_state: 'cipher',
  item_locations: [],
  created_by: OWNER,
  created_at: AT,
  updated_at: AT,
  lifecycle_status: 'live',
  verification_status: 'pending',
  verified_fields: [],
  source_id: null,
  custodian_org_id: null, custodian_coordinator_id: null,
  updated_by: null,
  version: 3,
  subject_birth_year: null,
  created_at_key: '2026-12-01T10:00:00.000000Z',
  ...over,
});

const networkConfig = {
  domains: [{ id: 'seeker', contact_fields: { phone: 'mobile' }, card: { title_field: 'name' } }],
};
const verifiedRow = { recordStatus: 'active', verifiedBy: 'did:web:verifier', issuedAt: new Date('2026-11-01T00:00:00Z'), signatureCheckedAt: new Date('2026-11-30T00:00:00Z') };

beforeEach(() => {
  vi.clearAllMocks();
  dbState.inserted = [];
  dbState.insertFails = false;
  dbState.transactions = 0;
  configState.verificationConfig.hash_key = 'k';
  vi.mocked(getNetworkConfigById).mockResolvedValue(networkConfig as never);
  vi.mocked(decryptItemPrivate).mockImplementation(({ item_state }) => ({
    mergedState: { ...item_state, name: 'Asha', mobile: '+919876543210' },
  }) as never);
  vi.mocked(readContacts).mockResolvedValue(
    new Map([[OWNER, { name: 'Account Name', email: 'asha@example.org', phone: null, emailVerified: true, phoneVerified: false }]]),
  );
});

describe('buildItemReads', () => {
  it('answers the stored item, private fields masked, with no reveal or extras', async () => {
    const out = await buildItemReads([row(ITEM_A)], { fields: undefined, reveal: [], include: [] }, log);
    expect(out.revealed).toEqual([]);
    expect(out.data).toHaveLength(1);
    expect(out.data[0]).toMatchObject({ item_id: ITEM_A, item_state: { name: 'A***' }, version: 3, created_at: AT.toISOString() });
    expect(out.data[0]).not.toHaveProperty('contact');
    expect(out.data[0]).not.toHaveProperty('verification');
    expect(out.data[0]).not.toHaveProperty('item_private_state');
    expect(decryptItemPrivate).not.toHaveBeenCalled();
    expect(readContacts).not.toHaveBeenCalled();
  });

  it('keeps only the named fields, and always the item id', async () => {
    const out = await buildItemReads([row(ITEM_A)], { fields: ['lifecycle_status'], reveal: [], include: [] }, log);
    expect(out.data[0]).toEqual({ item_id: ITEM_A, lifecycle_status: 'live' });
  });

  it('reveals the private state and records the reveal', async () => {
    const out = await buildItemReads([row(ITEM_A)], { fields: undefined, reveal: ['private_state'], include: [] }, log);
    expect(out.data[0]?.item_state).toEqual({ name: 'Asha', city: 'Pune', mobile: '+919876543210' });
    expect(out.revealed).toEqual([{ itemId: ITEM_A, ownerId: OWNER }]);
    expect(readContacts).not.toHaveBeenCalled();
  });

  it('reveals the contact from the profile first, then the account', async () => {
    const out = await buildItemReads([row(ITEM_A)], { fields: undefined, reveal: ['contact'], include: [] }, log);
    expect(out.data[0]?.item_state).toEqual({ name: 'A***', city: 'Pune' });
    expect(out.data[0]?.contact).toMatchObject({
      phone: { value: '+919876543210', source: 'item' },
      email: { value: 'asha@example.org', source: 'user' },
    });
    expect(out.revealed).toEqual([{ itemId: ITEM_A, ownerId: OWNER }]);
  });

  it('marks a row whose decrypt failed and does not count it as revealed', async () => {
    vi.mocked(decryptItemPrivate).mockImplementation(() => {
      throw new Error('bad key');
    });
    const out = await buildItemReads([row(ITEM_A)], { fields: undefined, reveal: ['private_state', 'contact'], include: [] }, log);
    expect(out.data[0]?.reveal_failed).toBe(true);
    expect(out.data[0]).not.toHaveProperty('contact');
    expect(out.data[0]?.item_state).toEqual({ name: 'A***', city: 'Pune' });
    expect(out.revealed).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ operation: 'items.read.row_failed', item_id: ITEM_A }), expect.any(String));
  });

  it('carries verified_fields on every row, and honours fields=', async () => {
    const all = await buildItemReads([row(ITEM_A, { verified_fields: ['name'] })], { fields: undefined, reveal: [], include: [] }, log);
    expect(all.data[0]?.verified_fields).toEqual(['name']);
    const named = await buildItemReads([row(ITEM_A, { verified_fields: ['name'] })], { fields: ['verified_fields'], reveal: [], include: [] }, log);
    expect(named.data[0]).toEqual({ item_id: ITEM_A, verified_fields: ['name'] });
    const other = await buildItemReads([row(ITEM_A, { verified_fields: ['name'] })], { fields: ['item_state'], reveal: [], include: [] }, log);
    expect(other.data[0]).not.toHaveProperty('verified_fields');
  });

  it('answers the verification status only, without a reveal', async () => {
    vi.mocked(loadCurrentRows).mockResolvedValue(new Map([[ITEM_A, verifiedRow]]) as never);
    vi.mocked(settingsFor).mockResolvedValue({ enabled: true } as never);
    const out = await buildItemReads([row(ITEM_A), row(ITEM_B)], { fields: undefined, reveal: [], include: ['verification'] }, log);
    expect(out.data[0]?.verification).toEqual({ status: 'verified', verified_by: 'did:web:verifier', verified_at: '2026-11-30T00:00:00.000Z' });
    expect(out.data[1]?.verification).toEqual({ status: 'pending', verified_by: null, verified_at: null });
    expect(buildItemVerificationBlock).not.toHaveBeenCalled();
  });

  it('answers not_applicable where verification is off or has no hash key', async () => {
    vi.mocked(loadCurrentRows).mockResolvedValue(new Map());
    vi.mocked(settingsFor).mockResolvedValue(null);
    const off = await buildItemReads([row(ITEM_A)], { fields: undefined, reveal: [], include: ['verification'] }, log);
    expect(off.data[0]?.verification).toEqual({ status: 'not_applicable', verified_by: null, verified_at: null });

    vi.mocked(settingsFor).mockResolvedValue({ enabled: true } as never);
    configState.verificationConfig.hash_key = undefined;
    const noKey = await buildItemReads([row(ITEM_A)], { fields: undefined, reveal: [], include: ['verification'] }, log);
    expect(noKey.data[0]?.verification?.status).toBe('not_applicable');
  });

  it('answers the full verification block with a private_state reveal', async () => {
    const block = { status: 'verified', verified_by: 'v', verified_at: '2026-11-30T00:00:00.000Z', required_fields: ['name'] };
    vi.mocked(loadCurrentRows).mockResolvedValue(new Map());
    vi.mocked(settingsFor).mockResolvedValue({ enabled: true } as never);
    vi.mocked(buildItemVerificationBlock).mockResolvedValue(block as never);
    const out = await buildItemReads([row(ITEM_A)], { fields: undefined, reveal: ['private_state'], include: ['verification'] }, log);
    expect(out.data[0]?.verification).toEqual(block);
    expect(buildItemVerificationBlock).toHaveBeenCalledWith(
      expect.objectContaining({ state: expect.objectContaining({ name: 'Asha' }), key: expect.objectContaining({ itemId: ITEM_A }) }),
    );
  });

  it('gives each item its latest profile consent record and whether it is given', async () => {
    vi.mocked(latestProfileConsent).mockResolvedValueOnce(
      new Map([
        [ITEM_B, { itemId: ITEM_B, decision: 'given' }],
        [ITEM_C, { itemId: ITEM_C, decision: 'withdrawn' }],
      ]) as never,
    );
    const out = await buildItemReads(
      [row(ITEM_A), row(ITEM_B), row(ITEM_C)],
      { fields: undefined, reveal: [], include: ['consent'] },
      log,
    );
    expect(out.data.map((d) => d.consent)).toEqual([
      { profile_creation: false, record: null },
      { profile_creation: true, record: { item_id: ITEM_B, decision: 'given' } },
      { profile_creation: false, record: { item_id: ITEM_C, decision: 'withdrawn' } },
    ]);
  });

  it('reads no consent for an empty page', async () => {
    const out = await buildItemReads([], { fields: undefined, reveal: [], include: ['consent'] }, log);
    expect(out).toEqual({ data: [], revealed: [] });
  });
});

describe('resolveDomainContext', () => {
  it('names the domain contact fields and the name fallback', async () => {
    const ctx = await resolveDomainContext(row(ITEM_A), log, 'p');
    expect(ctx).toMatchObject({ contactFields: { phone: 'mobile' }, nameFallbackField: 'name' });
  });

  it('degrades to an empty context when the network config cannot be read', async () => {
    vi.mocked(getNetworkConfigById).mockRejectedValue(new Error('down'));
    const ctx = await resolveDomainContext(row(ITEM_A), log, 'p');
    expect(ctx).not.toHaveProperty('contactFields');
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ operation: 'p.config_lookup_failed' }), expect.any(String));
  });

  it('has no contact fields for a domain the network does not list', async () => {
    const ctx = await resolveDomainContext(row(ITEM_A, { item_domain: 'provider' }), log, 'p');
    expect(ctx.contactFields).toBeUndefined();
  });
});

describe('writeItemRevealAudit', () => {
  it('writes one row per revealed item in one transaction', async () => {
    await writeItemRevealAudit([{ itemId: ITEM_A, ownerId: OWNER }, { itemId: ITEM_B, ownerId: OWNER }], 'viewer');
    expect(dbState.transactions).toBe(1);
    expect(dbState.inserted).toEqual([
      [
        { viewerUserId: 'viewer', revealedItemId: ITEM_A, revealedItemOwner: OWNER },
        { viewerUserId: 'viewer', revealedItemId: ITEM_B, revealedItemOwner: OWNER },
      ],
    ]);
  });

  it('writes nothing when nothing was revealed', async () => {
    await writeItemRevealAudit([], 'viewer');
    expect(dbState.transactions).toBe(0);
  });

  it('throws when the write fails, so the caller withholds the data', async () => {
    dbState.insertFails = true;
    await expect(writeItemRevealAudit([{ itemId: ITEM_A, ownerId: OWNER }], 'viewer')).rejects.toThrow('audit insert failed');
  });
});

describe('serialiseItem', () => {
  it('answers ISO timestamps and drops the private blob', () => {
    const out = serialiseItem(row(ITEM_A));
    expect(out.updated_at).toBe(AT.toISOString());
    expect(out).not.toHaveProperty('item_private_state');
    expect(out).not.toHaveProperty('created_at_key');
  });
});

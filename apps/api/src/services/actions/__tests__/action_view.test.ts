import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

// The read-side view behind GET /actions and GET /actions/{id}. Cases carried
// over from the removed GET /action/fetch suites (signals-dpg#1105): names and
// private-name reveal, facets, `q`, distance and column fields.
let itemRows: Array<Record<string, unknown>> = [];
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { select: () => ({ from: () => ({ where: async () => itemRows }) }) },
}));

const getNetworkConfigById = vi.fn();
vi.mock('@/network_configs', () => ({ getNetworkConfigById: (...a: unknown[]) => getNetworkConfigById(...a) }));

const decryptItemPrivate = vi.fn();
vi.mock('@/utils/item_decrypt', () => ({ decryptItemPrivate: (...a: unknown[]) => decryptItemPrivate(...a) }));

const getInteractionPiiRevealStatuses = vi.fn();
const getInteractionColumnFields = vi.fn();
vi.mock('@dpg/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/schemas')>()),
  getInteractionPiiRevealStatuses: (...a: unknown[]) => getInteractionPiiRevealStatuses(...a),
  getInteractionColumnFields: (...a: unknown[]) => getInteractionColumnFields(...a),
}));

const { buildActionView } = await import('../action_view');

const SCHEMAS = {
  seeker: {
    profile: {
      type: 'object',
      properties: {
        beneficiary_name: { type: 'string', private: true },
        looking_for: { type: 'array', items: { type: 'string' } },
        secret: { type: 'string', private: true },
      },
    },
  },
  provider: {
    job: {
      type: 'object',
      display_name_field: 'org_name',
      properties: { org_name: { type: 'string' }, sector: { type: 'string' }, salary: { type: 'string', private: true } },
    },
  },
};
const CONFIG = {
  id: 'n',
  domains: [
    { id: 'seeker', item_schemas: SCHEMAS.seeker },
    { id: 'provider', item_schemas: SCHEMAS.provider },
  ],
};

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;

const row = (over: Record<string, unknown> = {}) =>
  ({
    action_id: 'a1',
    action_type: 'apply',
    action_status: 'accepted',
    source_item_network: 'n',
    source_item_domain: 'seeker',
    source_item_type: 'profile',
    source_item_id: 'seeker-item',
    target_item_network: 'n',
    target_item_domain: 'provider',
    target_item_type: 'job',
    target_item_id: 'job-item',
    ...over,
  }) as never;

const seekerItem = (over: Record<string, unknown> = {}) => ({
  item_id: 'seeker-item',
  item_network: 'n',
  item_domain: 'seeker',
  item_type: 'profile',
  item_state: { beneficiary_name: 'M***', looking_for: ['cook'], secret: 'x' },
  item_locations: [{ lat: 12.97, lng: 77.59 }],
  item_private_state: 'enc',
  lifecycle_status: 'live',
  ...over,
});
const jobItem = (over: Record<string, unknown> = {}) => ({
  item_id: 'job-item',
  item_network: 'n',
  item_domain: 'provider',
  item_type: 'job',
  item_state: { org_name: 'Acme', sector: 'food', salary: '***' },
  item_locations: [{ lat: 12.98, lng: 77.6 }],
  item_private_state: '',
  lifecycle_status: 'live',
  ...over,
});

// The viewer owns the job (target side); the seeker is the counterparty.
const asProvider = { sidesOf: () => ({ source: false, target: true }) };

const view = (opts: Partial<Parameters<typeof buildActionView>[1]> = {}, rows = [row()]) =>
  buildActionView(rows, { ...asProvider, revealPrivateNames: true, facets: [], log, ...opts });

beforeEach(() => {
  vi.clearAllMocks();
  itemRows = [seekerItem(), jobItem()];
  getNetworkConfigById.mockResolvedValue(CONFIG);
  getInteractionPiiRevealStatuses.mockReturnValue(['accepted']);
  getInteractionColumnFields.mockReturnValue(['looking_for', 'secret']);
  decryptItemPrivate.mockReturnValue({ mergedState: { beneficiary_name: ' Meera ' } });
});

describe('buildActionView — names', () => {
  it('shows a public display name as-is', async () => {
    const v = await view();
    expect(v.displayName('job-item', 'a1', 'accepted')).toBe('Acme');
  });

  it('reveals a private name at a revealing status when the profile is live', async () => {
    const v = await view();
    await v.resolveRevealStatuses([row()]);
    expect(v.displayName('seeker-item', 'a1', 'accepted')).toBe('Meera');
    expect(decryptItemPrivate).toHaveBeenCalledWith({ item_state: expect.any(Object), item_private_state: 'enc' });
  });

  it('decrypts each private name once per view', async () => {
    const v = await view();
    await v.resolveRevealStatuses([row()]);
    v.displayName('seeker-item', 'a1', 'accepted');
    v.displayName('seeker-item', 'a1', 'accepted');
    expect(decryptItemPrivate).toHaveBeenCalledTimes(1);
  });

  it('keeps the mask at a non-revealing status', async () => {
    const v = await view();
    await v.resolveRevealStatuses([row({ action_status: 'created' })]);
    expect(v.displayName('seeker-item', 'a1', 'created')).toBe('M***');
  });

  it('keeps the mask when the named profile is not live', async () => {
    itemRows = [seekerItem({ lifecycle_status: 'paused' }), jobItem()];
    const v = await view();
    await v.resolveRevealStatuses([row()]);
    expect(v.displayName('seeker-item', 'a1', 'accepted')).toBe('M***');
  });

  it('keeps the mask when the caller may not see private names (an org)', async () => {
    const v = await view({ revealPrivateNames: false });
    await v.resolveRevealStatuses([row()]);
    expect(v.displayName('seeker-item', 'a1', 'accepted')).toBe('M***');
    expect(decryptItemPrivate).not.toHaveBeenCalled();
  });

  it('falls back to the mask (logged) when decryption fails', async () => {
    decryptItemPrivate.mockImplementation(() => {
      throw new Error('bad key');
    });
    const v = await view();
    await v.resolveRevealStatuses([row()]);
    expect(v.displayName('seeker-item', 'a1', 'accepted')).toBe('M***');
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'pii decrypt failed in the action view — falling back to mask');
  });

  it('masks (logged) when the reveal statuses cannot be resolved', async () => {
    getInteractionPiiRevealStatuses.mockImplementation(() => {
      throw new Error('no interaction');
    });
    const v = await view();
    await v.resolveRevealStatuses([row()]);
    expect(v.displayName('seeker-item', 'a1', 'accepted')).toBe('M***');
  });

  it('a network whose config fails to load reveals nothing: private stays masked, public unnamed', async () => {
    getNetworkConfigById.mockRejectedValue(new Error('down'));
    const v = await view();
    await v.resolveRevealStatuses([row()]);
    expect(v.displayName('seeker-item', 'a1', 'accepted')).toBe('M***');
    expect(decryptItemPrivate).not.toHaveBeenCalled();
    expect(v.displayName('job-item', 'a1', 'accepted')).toBeNull();
  });

  it('a legacy row with no ciphertext shows its mask', async () => {
    itemRows = [seekerItem({ item_private_state: null }), jobItem()];
    decryptItemPrivate.mockReturnValue({ mergedState: {} });
    const v = await view();
    await v.resolveRevealStatuses([row()]);
    expect(v.displayName('seeker-item', 'a1', 'accepted')).toBe('M***');
  });

  it('answers null for an unknown item', async () => {
    const v = await view();
    expect(v.displayName('gone', 'a1', 'accepted')).toBeNull();
  });
});

describe('buildActionView — search, facets, distance, sides', () => {
  it('q matches a visible name only, never a masked one', async () => {
    const hidden = await view({ q: 'meera' });
    await hidden.resolveRevealStatuses([row({ action_status: 'created' })]);
    expect(hidden.passesSearch(row({ action_status: 'created' }))).toBe(false);

    const shown = await view({ q: 'meera' });
    await shown.resolveRevealStatuses([row()]);
    expect(shown.passesSearch(row())).toBe(true);
    expect((await view({ q: 'acme' })).passesSearch(row())).toBe(true);
  });

  it('a facet on a declared field filters on the counterparty state', async () => {
    expect(await (await view({ facets: [{ field: 'looking_for', values: ['cook'] }] })).passesFacets(row())).toBe(true);
    expect(await (await view({ facets: [{ field: 'looking_for', values: ['driver'] }] })).passesFacets(row())).toBe(false);
  });

  it('a facet on a private or undeclared field has no effect', async () => {
    const v = await view({ facets: [{ field: 'secret', values: ['nope'] }, { field: 'made_up', values: ['z'] }] });
    expect(await v.passesFacets(row())).toBe(true);
  });

  it('a facet scoped to another domain does not apply', async () => {
    const v = await view({ facets: [{ domain: 'provider', field: 'sector', values: ['tech'] }] });
    expect(await v.passesFacets(row())).toBe(true);
  });

  it('no facets passes every row', async () => {
    expect(await (await view()).passesFacets(row())).toBe(true);
  });

  it('distance is between the two sides, null without locations', async () => {
    const v = await view();
    expect(v.distanceFor(row())).toBeGreaterThan(0);
    itemRows = [seekerItem({ item_locations: null }), jobItem()];
    expect((await view()).distanceFor(row())).toBeNull();
  });

  it('the counterparty is the side the viewer does not hold', async () => {
    const asSeeker = await view({ sidesOf: () => ({ source: true, target: false }) });
    expect(asSeeker.counterpartyId(row())).toBe('job-item');
    expect(asSeeker.ownershipRoles(row())).toEqual(['initiated']);
    const provider = await view();
    expect(provider.counterpartyId(row())).toBe('seeker-item');
    expect(provider.ownershipRoles(row())).toEqual(['received']);
  });
});

describe('buildActionView — counterparty column fields', () => {
  it('keeps only declared, non-private, non-empty fields', async () => {
    const cp = await (await view()).counterpartyFor(row());
    expect(cp).toEqual({ network: 'n', domain: 'seeker', item_type: 'profile', column_fields: { looking_for: ['cook'] } });
    expect(getInteractionColumnFields).toHaveBeenCalledWith(CONFIG, expect.anything(), 'from');
  });

  it('a resolution failure gives no values (logged), not an error', async () => {
    getInteractionColumnFields.mockImplementation(() => {
      throw new Error('bad config');
    });
    const cp = await (await view()).counterpartyFor(row());
    expect(cp?.column_fields).toEqual({});
  });

  it('null when the counterparty item is gone', async () => {
    itemRows = [jobItem()];
    expect(await (await view()).counterpartyFor(row())).toBeNull();
  });
});

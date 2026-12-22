import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- mocks (hoisted) -------------------------------------------------------
// Every dependency of item_service is mocked so these stay fast unit tests:
// the real create/update paths are only otherwise covered by the excluded
// *.integration.test.ts suites (which need live Postgres + Redis).
const {
  getCurrentApiBaseUrl,
  isServedDomainBinding,
  getNetworkConfigById,
  getDomainItemTypes,
  getDomainItemSchema,
  getInstanceCustomItemSchemaUrl,
  buildNetworkItemSchemaUrl,
  getOrFetchSchemaByUrl,
  validateAgainstJsonSchema,
  splitItemStateByPrivacy,
  maskPrivateState,
  mergeMasksIntoPublic,
  mergeItemStateWithPrivate,
  primaryAddressChanged,
  isPrimaryAddressBlank,
  isLocationFieldPrivate,
  classify_item,
  hasAcceptedProfileConsent,
  is_populated,
  encryptPiiBlob,
  decryptPiiBlob,
  getPiiKey,
  jitterCoordinate,
  geocodeLocationsFromState,
  findLocationOutsideCountry,
  guardianConsentRequired,
  guardianProfileConsentRow,
  apiConfig,
  geocodingConfig,
} = vi.hoisted(() => ({
  getCurrentApiBaseUrl: vi.fn(),
  isServedDomainBinding: vi.fn(),
  getNetworkConfigById: vi.fn(),
  getDomainItemTypes: vi.fn(),
  getDomainItemSchema: vi.fn(),
  getInstanceCustomItemSchemaUrl: vi.fn(),
  buildNetworkItemSchemaUrl: vi.fn(),
  getOrFetchSchemaByUrl: vi.fn(),
  validateAgainstJsonSchema: vi.fn(),
  splitItemStateByPrivacy: vi.fn(),
  maskPrivateState: vi.fn(),
  mergeMasksIntoPublic: vi.fn(),
  mergeItemStateWithPrivate: vi.fn(),
  primaryAddressChanged: vi.fn(),
  isPrimaryAddressBlank: vi.fn(),
  isLocationFieldPrivate: vi.fn(),
  classify_item: vi.fn(),
  hasAcceptedProfileConsent: vi.fn(),
  is_populated: vi.fn(),
  encryptPiiBlob: vi.fn(),
  decryptPiiBlob: vi.fn(),
  getPiiKey: vi.fn(),
  jitterCoordinate: vi.fn(),
  geocodeLocationsFromState: vi.fn(),
  findLocationOutsideCountry: vi.fn(),
  guardianConsentRequired: vi.fn(),
  guardianProfileConsentRow: vi.fn(),
  apiConfig: { allow_extra_schema_data: false, max_profiles_per_user: 3, max_wards_per_guardian: 2 },
  geocodingConfig: { jitter_min_meters: 100, jitter_max_meters: 250, country: 'IN' },
}));

/* eslint-disable @typescript-eslint/no-explicit-any */
vi.mock('../verification/edit_check.js', () => ({
  applyVerificationEditCheck: vi.fn(async () => 'none'),
  invalidateActiveVerification: vi.fn(async () => undefined),
}));

vi.mock('drizzle-orm', () => ({
  and: (...conds: any[]) => ({ op: 'and', conds }),
  eq: (col: any, val: any) => ({ op: 'eq', col, val }),
  ne: (col: any, val: any) => ({ op: 'ne', col, val }),
  or: (...conds: any[]) => ({ op: 'or', conds }),
  desc: (col: any) => ({ op: 'desc', col }),
  isNull: (col: any) => ({ op: 'isNull', col }),
  inArray: (col: any, vals: any) => ({ op: 'inArray', col, vals }),
  isNotNull: (col: any) => ({ op: 'isNotNull', col }),
  gte: (col: any, val: any) => ({ op: 'gte', col, val }),
  count: () => ({ op: 'count' }),
  sql: (strings: TemplateStringsArray, ...values: any[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  }),
}));

const { addSubjectContact } = vi.hoisted(() => ({ addSubjectContact: vi.fn() }));
const { countWards } = vi.hoisted(() => ({ countWards: vi.fn(async (..._a: unknown[]) => 0) }));
vi.mock('@/services/minor_wards', () => ({ countWards: (...a: unknown[]) => countWards(...a) }));
vi.mock('../items/profile_contacts.js', () => ({
  addSubjectContact: (...a: unknown[]) => addSubjectContact(...a),
  syncProfileContacts: async () => ({ added: 0, removed: 0, orphansDeleted: 0, skipped: 0 }),
  removeProfileContacts: async () => ({ removed: 0, orphansDeleted: 0 }),
}));

vi.mock('@dpg/schemas', async () => ({
  // The real class, so `instanceof` in the service sees the same constructor the
  // tests throw.
  JsonSchemaValidationError: (await vi.importActual<typeof import('@dpg/schemas')>('@dpg/schemas/network_workflow'))
    .JsonSchemaValidationError,
  getDomainItemSchema: (...a: any[]) => getDomainItemSchema(...a),
  getDomainItemTypes: (...a: any[]) => getDomainItemTypes(...a),
  getDomainNamedContacts: () => [],
  getInstanceCustomItemSchemaUrl: (...a: any[]) => getInstanceCustomItemSchemaUrl(...a),
  isLocationFieldPrivate: (...a: any[]) => isLocationFieldPrivate(...a),
  maskPrivateState: (...a: any[]) => maskPrivateState(...a),
  mergeMasksIntoPublic: (...a: any[]) => mergeMasksIntoPublic(...a),
  mergeItemStateWithPrivate: (...a: any[]) => mergeItemStateWithPrivate(...a),
  primaryAddressChanged: (...a: any[]) => primaryAddressChanged(...a),
  isPrimaryAddressBlank: (...a: any[]) => isPrimaryAddressBlank(...a),
  splitItemStateByPrivacy: (...a: any[]) => splitItemStateByPrivacy(...a),
  validateAgainstJsonSchema: (...a: any[]) => validateAgainstJsonSchema(...a),
}));

vi.mock('../items/classifier.js', () => ({
  classify_item: (...a: any[]) => classify_item(...a),
  DEFAULT_GO_LIVE_GATES: ['schema_required'],
}));

vi.mock('../consent_acceptance.js', () => ({
  hasAcceptedProfileConsent: (...a: any[]) => hasAcceptedProfileConsent(...a),
}));

vi.mock('../metrics/profile_completion.js', () => ({
  is_populated: (...a: any[]) => is_populated(...a),
}));

vi.mock('@dpg/auth', () => ({
  encryptPiiBlob: (...a: any[]) => encryptPiiBlob(...a),
  decryptPiiBlob: (...a: any[]) => decryptPiiBlob(...a),
  getPiiKey: (...a: any[]) => getPiiKey(...a),
}));

vi.mock('@dpg/database', () => ({
  items: {
    item_network: 'items.item_network',
    item_domain: 'items.item_domain',
    item_type: 'items.item_type',
    item_id: 'items.item_id',
    item_instance_url: 'items.item_instance_url',
    item_schema_url: 'items.item_schema_url',
    item_state: 'items.item_state',
    item_private_state: 'items.item_private_state',
    item_locations: 'items.item_locations',
    lifecycle_status: 'items.lifecycle_status',
    created_by: 'items.created_by',
    created_at: 'items.created_at',
    updated_at: 'items.updated_at',
  },
}));

// The real store imports the schemas package this file mocks piecemeal. The
// stand-in answers through the exec the test built, so each test decides what
// the account lookup returns.
vi.mock('@/services/accounts/account_store', () => ({
  findAccountById: (id: string, exec: { findAccount: (id: string) => Promise<unknown> }) => exec.findAccount(id),
}));

vi.mock('@api/db/postgres/schema', () => ({
  consent_record: {
    id: 'cr.id',
    userId: 'cr.userId',
    level: 'cr.level',
    consentCategory: 'cr.consentCategory',
    itemId: 'cr.itemId',
    source: 'cr.source',
    givenBy: 'cr.givenBy',
    decision: 'cr.decision',
    seq: 'cr.seq',
    documentVersion: 'cr.documentVersion',
    acceptedAt: 'cr.acceptedAt',
    metadata: 'cr.metadata',
  },
}));

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));

vi.mock('@/utils/served_domain_guard', () => ({
  isServedDomainBinding: (...a: any[]) => isServedDomainBinding(...a),
}));

vi.mock('../guardian_consent_rows', async () => {
  const actual = await vi.importActual<typeof import('../guardian_consent_rows')>('../guardian_consent_rows');
  return {
    guardianItemDocumentRow: actual.guardianItemDocumentRow,
    guardianProfileConsentRow: (...a: any[]) => guardianProfileConsentRow(...a),
  };
});

vi.mock('@/network_configs', () => ({
  getNetworkConfigById: (...a: any[]) => getNetworkConfigById(...a),
}));

vi.mock('@/services/minor', () => ({
  guardianConsentRequired: (...a: any[]) => guardianConsentRequired(...a),
  isMinor: (age: number) => age < 18,
}));

vi.mock('@/services/geocoding/resolve_locations_for_create', () => ({
  geocodeLocationsFromState: (...a: any[]) => geocodeLocationsFromState(...a),
}));

vi.mock('@/services/geocoding/country_boundary', () => ({
  findLocationOutsideCountry: (...a: any[]) => findLocationOutsideCountry(...a),
}));

vi.mock('@/services/geocoding/jitter', () => ({
  jitterCoordinate: (...a: any[]) => jitterCoordinate(...a),
}));

vi.mock('@/network_schema_cache', () => ({
  buildNetworkItemSchemaUrl: (...a: any[]) => buildNetworkItemSchemaUrl(...a),
  getOrFetchSchemaByUrl: (...a: any[]) => getOrFetchSchemaByUrl(...a),
}));

vi.mock('@/config', () => ({ apiConfig, geocodingConfig, getCurrentApiBaseUrl }));
/* eslint-enable @typescript-eslint/no-explicit-any */

import {
  ItemServiceError,
  createItemInternal,
  guardianGateBlocksGoLive,
  isItemOwnedBy,
  jitterPrivateLocations,
  liveLimitMessage,
  primaryLocation,
  promoteItemOnProfileConsent,
  sameLocations,
  updateItemInternal,
  recordGuardianProfileConsentAndPromote,
  type DbOrTx,
  type ItemLocation,
} from '../item_service';

// --- fake drizzle executor -------------------------------------------------
type Row = Record<string, unknown>;

interface Recorded {
  inserts: Array<{ table: unknown; values: Row }>;
  updates: Array<{ set: Row; where: unknown }>;
  executes: unknown[];
  selectWheres: unknown[];
  conflicts: unknown[];
  order: string[];
}

function makeExec() {
  const rec: Recorded = {
    inserts: [],
    updates: [],
    executes: [],
    selectWheres: [],
    conflicts: [],
    order: [],
  };
  const queue: Row[][] = [];
  const state = {
    failWith: null as Error | null,
  };

  const next = (): Promise<Row[]> =>
    state.failWith
      ? Promise.reject(state.failWith)
      : Promise.resolve(queue.shift() ?? []);

  // Thenable: some call sites await `.where(...)` directly, others chain
  // `.limit(1)`. BOTH then callbacks are forwarded, otherwise a rejected query
  // would hang the await until the test timeout.
  const thenableRows = () => ({
    then: (res: (v: Row[]) => unknown, rej?: (e: unknown) => unknown) =>
      next().then(res, rej),
    limit: (_n: number) => next(),
    returning: (_cols?: Row) => next(),
    orderBy: (..._cols: unknown[]) => thenableRows(),
  });

  const exec = {
    findAccount: async (_id: string) => {
      rec.order.push('select');
      rec.selectWheres.push(undefined);
      const [row] = await thenableRows();
      return row ?? null;
    },
    select: (_cols?: Row) => ({
      from: (_table: unknown) => ({
        where: (w?: unknown) => {
          rec.order.push('select');
          rec.selectWheres.push(w);
          return thenableRows();
        },
      }),
    }),
    execute: (q: unknown) => {
      rec.order.push('execute');
      rec.executes.push(q);
      // The advisory-lock execute ignores its result.
      return Promise.resolve({ rows: [] });
    },
    insert: (table: unknown) => ({
      values: (values: Row) => {
        rec.order.push('insert');
        rec.inserts.push({ table, values });
        return {
          onConflictDoNothing: (o?: unknown) => {
            rec.conflicts.push(o);
            return { returning: (_cols?: Row) => next() };
          },
          onConflictDoUpdate: (o?: unknown) => {
            rec.conflicts.push(o);
            return Promise.resolve([]);
          },
          returning: (_cols?: Row) => next(),
        };
      },
    }),
    update: (_table: unknown) => ({
      set: (values: Row) => ({
        where: (w: unknown) => {
          rec.order.push('update');
          rec.updates.push({ set: values, where: w });
          return {
            then: (res: (v: Row[]) => unknown, rej?: (e: unknown) => unknown) =>
              Promise.resolve([] as Row[]).then(res, rej),
            returning: (_cols?: Row) => next(),
          };
        },
      }),
    }),
    // A nested transaction (savepoint) runs on the same fake executor.
    transaction: (fn: (tx: unknown) => unknown) => fn(exec),
  };

  return { exec: exec as unknown as DbOrTx, rec, queue, state };
}

const ROW = { itemNetwork: 'blue_dot', itemDomain: 'student', itemType: 'profile_1.0', itemId: 'i1' };


function setDefaults() {
  getCurrentApiBaseUrl.mockReturnValue('https://api.test');
  isServedDomainBinding.mockReturnValue(true);
  getNetworkConfigById.mockResolvedValue({ domains: [{ id: 'student' }] });
  getDomainItemTypes.mockReturnValue(['profile_1.0']);
  getDomainItemSchema.mockReturnValue({ required: ['name'] });
  getInstanceCustomItemSchemaUrl.mockReturnValue(undefined);
  buildNetworkItemSchemaUrl.mockReturnValue('https://cfg.test/schema/profile_1.0');
  getOrFetchSchemaByUrl.mockResolvedValue({ required: ['name'] });
  validateAgainstJsonSchema.mockImplementation(() => undefined);
  splitItemStateByPrivacy.mockImplementation((_s: unknown, state: Row) => ({
    publicState: state,
    privateState: {},
  }));
  maskPrivateState.mockReturnValue({});
  mergeMasksIntoPublic.mockImplementation((pub: Row, masks: Row) => ({ ...pub, ...masks }));
  mergeItemStateWithPrivate.mockImplementation((pub: Row, priv: Row) => ({ ...pub, ...priv }));
  primaryAddressChanged.mockReturnValue(false);
  isPrimaryAddressBlank.mockReturnValue(false);
  isLocationFieldPrivate.mockReturnValue(false);
  classify_item.mockReturnValue({ lifecycle_status: 'draft' });
  hasAcceptedProfileConsent.mockResolvedValue(false);
  is_populated.mockImplementation((v: unknown) => v !== undefined && v !== null && v !== '');
  encryptPiiBlob.mockImplementation((plain: string) => `enc:${plain}`);
  decryptPiiBlob.mockImplementation((blob: string) => blob.replace(/^enc:/, ''));
  getPiiKey.mockReturnValue('pii-key');
  jitterCoordinate.mockImplementation((loc: ItemLocation) => ({ ...loc, lat: loc.lat + 0.001 }));
  geocodeLocationsFromState.mockResolvedValue([]);
  guardianConsentRequired.mockReturnValue(false);
  guardianProfileConsentRow.mockImplementation((args: { userId: string; itemId: string }) => ({
    userId: args.userId,
    itemId: args.itemId,
    source: 'guardian',
  }));
  apiConfig.allow_extra_schema_data = false;
  apiConfig.max_profiles_per_user = 3;
}

beforeEach(() => {
  vi.resetAllMocks();
  setDefaults();
});

const createParams = (over: Partial<Parameters<typeof createItemInternal>[1]> = {}) => ({
  item_network: 'blue_dot',
  item_domain: 'student',
  item_type: 'profile_1.0',
  created_by: 'u1',
  actor: 'account:u1',
  ...over,
});

// ---------------------------------------------------------------------------
describe('primaryLocation', () => {
  it('returns the first location', () => {
    expect(primaryLocation([{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }])).toEqual({ lat: 1, lng: 2 });
  });

  it('returns null for empty / null / undefined', () => {
    expect(primaryLocation([])).toBeNull();
    expect(primaryLocation(null)).toBeNull();
    expect(primaryLocation(undefined)).toBeNull();
  });
});

describe('sameLocations', () => {
  it('is true for identical arrays including labels', () => {
    expect(
      sameLocations([{ lat: 1, lng: 2, label: 'x' }], [{ lat: 1, lng: 2, label: 'x' }]),
    ).toBe(true);
  });

  it('treats a missing label as equal to an undefined label', () => {
    expect(sameLocations([{ lat: 1, lng: 2 }], [{ lat: 1, lng: 2, label: undefined }])).toBe(true);
  });

  it('is false on length, coordinate or label differences', () => {
    expect(sameLocations([{ lat: 1, lng: 2 }], [])).toBe(false);
    expect(sameLocations([{ lat: 1, lng: 2 }], [{ lat: 1, lng: 9 }])).toBe(false);
    expect(sameLocations([{ lat: 1, lng: 2 }], [{ lat: 9, lng: 2 }])).toBe(false);
    expect(
      sameLocations([{ lat: 1, lng: 2, label: 'a' }], [{ lat: 1, lng: 2, label: 'b' }]),
    ).toBe(false);
  });

  it('is order-sensitive', () => {
    const a = [{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }];
    const b = [{ lat: 2, lng: 2 }, { lat: 1, lng: 1 }];
    expect(sameLocations(a, b)).toBe(false);
  });
});

describe('jitterPrivateLocations', () => {
  it('jitters every point of a PRIVATE location field with the configured annulus + PII key', () => {
    isLocationFieldPrivate.mockReturnValue(true);

    const out = jitterPrivateLocations([{ lat: 10, lng: 20 }, { lat: 30, lng: 40 }], { x: 1 });

    expect(out).toEqual([{ lat: 10.001, lng: 20 }, { lat: 30.001, lng: 40 }]);
    expect(jitterCoordinate).toHaveBeenCalledTimes(2);
    expect(jitterCoordinate).toHaveBeenNthCalledWith(1, { lat: 10, lng: 20 }, 100, 250, 'pii-key');
  });

  it('returns non-private locations unchanged', () => {
    isLocationFieldPrivate.mockReturnValue(false);
    const locs = [{ lat: 10, lng: 20 }];
    expect(jitterPrivateLocations(locs, { x: 1 })).toBe(locs);
    expect(jitterCoordinate).not.toHaveBeenCalled();
  });

  it('short-circuits on an empty list or a missing schema', () => {
    isLocationFieldPrivate.mockReturnValue(true);
    expect(jitterPrivateLocations([], { x: 1 })).toEqual([]);
    expect(jitterPrivateLocations([{ lat: 1, lng: 2 }], null)).toEqual([{ lat: 1, lng: 2 }]);
    expect(jitterPrivateLocations([{ lat: 1, lng: 2 }], undefined)).toEqual([{ lat: 1, lng: 2 }]);
    expect(jitterCoordinate).not.toHaveBeenCalled();
  });
});

describe('isItemOwnedBy', () => {
  const ref = { network: 'blue_dot', item_domain: 'student', item_type: 'profile_1.0', item_id: 'i1' };

  it('is true when the ownership-scoped query returns a row', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ created_by: 'u1' }]);

    await expect(isItemOwnedBy('u1', ref, exec)).resolves.toBe(true);
    // Partition-pruning columns + created_by are all part of the filter.
    expect(JSON.stringify(rec.selectWheres[0])).toContain('items.created_by');
    expect(JSON.stringify(rec.selectWheres[0])).toContain('items.item_network');
  });

  it('is false when no row matches', async () => {
    const { exec } = makeExec();
    await expect(isItemOwnedBy('u2', ref, exec)).resolves.toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe('createItemInternal — schema resolution guards', () => {
  it('400 UNSERVED_DOMAIN when the (network, domain) binding is not served', async () => {
    isServedDomainBinding.mockReturnValue(false);
    const { exec } = makeExec();

    await expect(createItemInternal(exec, createParams())).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'UNSERVED_DOMAIN',
    });
  });

  it('400 INVALID_ITEM_STATE forwarding the network-config error message', async () => {
    getNetworkConfigById.mockRejectedValue(new Error('no such network'));
    const { exec } = makeExec();

    await expect(createItemInternal(exec, createParams())).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'INVALID_ITEM_STATE',
      message: 'no such network',
    });
  });

  it('400 INVALID_ITEM_STATE when the item_type is not declared for the domain', async () => {
    getDomainItemTypes.mockReturnValue(['post_1.0']);
    const { exec } = makeExec();

    await expect(
      createItemInternal(exec, createParams()),
    ).rejects.toThrow(/Item type "profile_1.0" is not defined for domain "student"/);
  });

  it('400 INVALID_ITEM_STATE when item_state fails schema validation', async () => {
    validateAgainstJsonSchema.mockImplementation(() => {
      throw new Error('name must be a string');
    });
    const { exec } = makeExec();

    await expect(
      createItemInternal(exec, createParams({ item_state: { name: 7 } })),
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_ITEM_STATE' });
  });

  it('validates with allowAdditionalProperties from config and required keys ignored', async () => {
    apiConfig.allow_extra_schema_data = true;
    getDomainItemSchema.mockReturnValue({ required: ['name', 'age'] });
    const { exec, queue } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ item_state: { name: 'a' } }));

    expect(validateAgainstJsonSchema).toHaveBeenCalledWith(
      { required: ['name', 'age'] },
      { name: 'a' },
      'item_state',
      { allowAdditionalProperties: true, ignoredKeys: ['name', 'age'] },
    );
  });
});

describe('createItemInternal — backend-generated URLs', () => {
  it('generates item_instance_url + item_schema_url and ignores any client-supplied values', async () => {
    // A client cannot set these: they are not part of the service params, and
    // even smuggled through they must never reach the insert.
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    const smuggled = {
      ...createParams(),
      item_instance_url: 'https://evil.example',
      item_schema_url: 'https://evil.example/schema',
    };
    await createItemInternal(exec, smuggled);

    expect(rec.inserts[0].values.item_instance_url).toBe('https://api.test');
    expect(rec.inserts[0].values.item_schema_url).toBe('https://cfg.test/schema/profile_1.0');
  });

  it('falls back to the instance-local schema URL when the network config has none', async () => {
    buildNetworkItemSchemaUrl.mockReturnValue(null);
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    expect(rec.inserts[0].values.item_schema_url).toBe(
      'https://api.test/api/v1/network/schema/blue_dot/student/profile_1.0',
    );
  });

  it('prefers an instance-custom schema URL and fetches that schema', async () => {
    getInstanceCustomItemSchemaUrl.mockReturnValue('https://api.test/custom/profile_1.0');
    getOrFetchSchemaByUrl.mockResolvedValue({ required: ['nickname'] });
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    expect(getOrFetchSchemaByUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        schemaUrl: 'https://api.test/custom/profile_1.0',
        kind: 'instance_custom_item_schema',
      }),
    );
    expect(rec.inserts[0].values.item_schema_url).toBe('https://api.test/custom/profile_1.0');
    // The network-config schema is not consulted when a custom one resolved.
    expect(getDomainItemSchema).not.toHaveBeenCalled();
  });

  it('falls back to the network-config schema when the custom fetch yields nothing', async () => {
    getInstanceCustomItemSchemaUrl.mockReturnValue('https://api.test/custom/profile_1.0');
    getOrFetchSchemaByUrl.mockResolvedValue(null);
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    expect(getDomainItemSchema).toHaveBeenCalled();
    expect(rec.inserts[0].values.item_schema_url).toBe('https://cfg.test/schema/profile_1.0');
  });
});

describe('createItemInternal — custodian', () => {
  type SqlFragment = { text: string; values: unknown[] };
  const isSqlFragment = (v: unknown): v is SqlFragment =>
    typeof v === 'object' && v !== null && 'text' in v && 'values' in v;

  it('makes the acting aggregator the custodian', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ acting_aggregator_org_id: 'org_agg' }));

    expect(rec.inserts[0].values.custodian_org_id).toBe('org_agg');
  });

  it('records the acting caller as updated_by on create; version starts at the column default', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ actor: 'service:aggregator-dpg' }));

    expect(rec.inserts[0].values.updated_by).toBe('service:aggregator-dpg');
    expect(rec.inserts[0].values).not.toHaveProperty('version');
  });

  it("without one, inherits the newest same-domain profile's custodian, else the domain default", async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ item_domain: 'mentor' }));

    const custodian = rec.inserts[0].values.custodian_org_id;
    expect(isSqlFragment(custodian)).toBe(true);
    if (!isSqlFragment(custodian)) return;
    expect(custodian.text).toMatch(/SELECT custodian_org_id FROM items/);
    expect(custodian.text).toMatch(/lifecycle_status <> 'retired'/);
    expect(custodian.values.slice(0, 3)).toEqual(['blue_dot', 'mentor', 'u1']);
    const lookup = custodian.values[3];
    expect(isSqlFragment(lookup) && lookup.text).toMatch(/FROM organization/);
    expect(isSqlFragment(lookup) && lookup.values).toContain('blue_dot/mentor');
    // Never the account's onboarding org, which may belong to another domain.
    expect(custodian.text).not.toMatch(/onboarded_by_org_id/);
  });

  it('does not refuse a profile in a second domain, and records the domain on the account', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await expect(
      createItemInternal(exec, createParams({ item_domain: 'mentor' })),
    ).resolves.toMatchObject({ itemId: expect.anything() });
    // The cap's advisory lock, then the domain append; no domain claim.
    expect(rec.executes).toHaveLength(2);
    expect(rec.executes[1]).toMatchObject({ values: ['mentor', 'account:u1', 'u1', 'mentor'] });
  });
});

describe("createItemInternal — a minor's profile (#1095)", () => {
  it('stores the subject birth year and links the subject contact', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]); // profile cap
    countWards.mockResolvedValueOnce(1);
    queue.push([ROW]);

    await createItemInternal(
      exec,
      createParams({ subject_birth_year: 2014, subject_contact: { phone: '+919812345678' } }),
    );

    expect(rec.inserts[0].values.subject_birth_year).toBe(2014);
    expect(addSubjectContact).toHaveBeenCalledWith(
      exec,
      expect.objectContaining({ value: { phone: '+919812345678' }, actor: expect.any(String) }),
    );
  });

  it('409 GUARDIAN_WARD_LIMIT when the owner already holds the maximum of minor profiles', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]); // profile cap
    countWards.mockResolvedValueOnce(2);

    await expect(
      createItemInternal(exec, createParams({ subject_birth_year: new Date().getUTCFullYear() - 10 })),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'GUARDIAN_WARD_LIMIT' });
    expect(countWards).toHaveBeenLastCalledWith(exec, 'u1');
    expect(rec.inserts).toHaveLength(0);
  });

  it('stores null and links nothing when the owner is the subject', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    expect(rec.inserts[0].values.subject_birth_year).toBeNull();
    expect(addSubjectContact).not.toHaveBeenCalled();
  });
});

describe('createItemInternal — profile cap', () => {
  it('takes a transaction advisory lock on the profile owner before counting', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 1 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    expect(rec.order.slice(0, 2)).toEqual(['execute', 'select']);
    // Per owner, not per scope: one lock per user leaves no order to deadlock on.
    expect(rec.executes[0]).toMatchObject({ values: ['profile-limit:u1'] });
  });

  it('409 PROFILE_LIMIT_REACHED at the global cap', async () => {
    apiConfig.max_profiles_per_user = 2;
    const { exec, queue } = makeExec();
    queue.push([{ n: 2 }]);

    await expect(createItemInternal(exec, createParams())).rejects.toMatchObject({
      statusCode: 409,
      errorCode: 'PROFILE_LIMIT_REACHED',
    });
  });

  it('does not count retired profiles towards the cap (#737)', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 1 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    // selectWheres[0] is the cap's count — the first SELECT a create issues
    const where = JSON.stringify(rec.selectWheres[0]);
    expect(where).toContain('items.lifecycle_status');
    expect(where).toContain('retired');
    // The scope columns stay in the filter alongside it.
    expect(where).toContain('items.created_by');
    expect(where).toContain('items.item_type');
  });

  it('names retire, not delete, in the 409 message, with no numbers (#737, #927)', async () => {
    // Retire is the action that exists (per-row control in the UI, #347) and,
    // with the count above, the one that actually frees the slot.
    apiConfig.max_profiles_per_user = 1;
    const { exec, queue } = makeExec();
    queue.push([{ n: 1 }]);

    const err = await createItemInternal(exec, createParams()).catch((e: Error) => e);

    expect((err as Error).message).toBe(
      'This account has reached its profile limit. Retire any profile to add another.',
    );
    expect((err as Error).message).not.toMatch(/\d/);
    expect(err).toMatchObject({ details: { limit_type: 'total' } });
  });

  it("uses the domain's profile_limits.total over the global default", async () => {
    apiConfig.max_profiles_per_user = 50;
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 1, total: 1 } }],
    });
    const { exec, queue } = makeExec();
    queue.push([{ n: 1 }]);

    await expect(createItemInternal(exec, createParams())).rejects.toMatchObject({
      statusCode: 409,
      errorCode: 'PROFILE_LIMIT_REACHED',
    });
  });

  it('checks the live slot and passes it to the classifier when profile_limits is set', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 2, total: 3 } }],
    });
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 2 }]); // total count: under 3
    queue.push([{ n: 2 }]); // live count: at 2, no slot
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({
        gates: ['schema_required', 'live_limit'],
        live_slot_free: false,
      }),
    );
    expect(JSON.stringify(rec.selectWheres[1])).toContain('live');
  });

  it('reports blockedByLiveLimit when the classifier holds the profile in draft', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 1, total: 3 } }],
    });
    classify_item.mockReturnValue({ lifecycle_status: 'draft', failed_gates: ['live_limit'] });
    const { exec, queue } = makeExec();
    queue.push([{ n: 1 }]);
    queue.push([{ n: 1 }]);
    queue.push([ROW]);

    await expect(createItemInternal(exec, createParams())).resolves.toMatchObject({
      blockedByLiveLimit: true,
    });
  });

  it('gives a free live slot without counting for skip_profile_limit callers', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 1, total: 1 } }],
    });
    const { exec, queue } = makeExec();
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ skip_profile_limit: true }));

    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ live_slot_free: true }),
    );
  });

  it('treats a non-finite cap as no cap (no lock, no count)', async () => {
    apiConfig.max_profiles_per_user = Number.POSITIVE_INFINITY;
    const { exec, queue, rec } = makeExec();
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    // No advisory lock, no count: only the domain append.
    expect(rec.executes).toHaveLength(1);
    expect(rec.order).toEqual(['execute', 'insert']);
  });

  it('skips the cap entirely for trusted callers (skip_profile_limit)', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ skip_profile_limit: true }));

    expect(rec.executes).toHaveLength(1);
    expect(rec.order).toEqual(['execute', 'insert']);
  });

  it('fails the create, not with a limit error, when the limits cannot be read', async () => {
    getNetworkConfigById
      .mockResolvedValueOnce({ domains: [{ id: 'student' }] })
      .mockRejectedValueOnce(new Error('config down'));
    const { exec, rec } = makeExec();

    await expect(createItemInternal(exec, createParams())).rejects.toThrow('config down');
    expect(rec.order).not.toContain('insert');
  });
});

describe('createItemInternal — storage shape', () => {
  it('stores masked public state, encrypts the private blob and jitters private coords', async () => {
    splitItemStateByPrivacy.mockReturnValue({
      publicState: { name: 'Asha' },
      privateState: { phone: '9990001111' },
    });
    maskPrivateState.mockReturnValue({ phone: '***' });
    isLocationFieldPrivate.mockReturnValue(true);
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    const out = await createItemInternal(
      exec,
      createParams({
        item_state: { name: 'Asha', phone: '9990001111' },
        item_locations: [{ lat: 12.9, lng: 77.6, label: 'home' }],
        consent_accepted: true,
      }),
    );

    const values = rec.inserts[0].values;
    expect(values.item_state).toEqual({ name: 'Asha', phone: '***' });
    expect(values.item_private_state).toBe('enc:{"phone":"9990001111"}');
    expect(values.item_locations).toEqual([{ lat: 12.901, lng: 77.6, label: 'home' }]);
    expect(values.lifecycle_status).toBe('live');
    expect(out).toEqual({ ...ROW, blockedByLiveLimit: false });
  });

  it('stores an empty private blob (no encryption) when nothing is private', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ item_state: { name: 'Asha' } }));

    expect(rec.inserts[0].values.item_private_state).toBe('');
    expect(encryptPiiBlob).not.toHaveBeenCalled();
  });

  it('classifies against the SUBMITTED state, current_status draft and consent_accepted defaulting to false', async () => {
    const { exec, queue } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams({ item_state: { name: 'Asha' } }));

    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({
        schema: { required: ['name'] },
        merged_state: { name: 'Asha' },
        current_status: 'draft',
        consent_accepted: false,
      }),
    );
  });

  it('defaults item_state to {} and item_locations to []', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([ROW]);

    await createItemInternal(exec, createParams());

    expect(rec.inserts[0].values.item_locations).toEqual([]);
    expect(splitItemStateByPrivacy).toHaveBeenCalledWith({ required: ['name'] }, {});
  });

  it('409 ITEM_ALREADY_EXISTS when the insert conflicted (returning nothing)', async () => {
    const { exec, queue } = makeExec();
    queue.push([{ n: 0 }]);
    queue.push([]);

    await expect(createItemInternal(exec, createParams())).rejects.toMatchObject({
      statusCode: 409,
      errorCode: 'ITEM_ALREADY_EXISTS',
    });
  });
});

// ---------------------------------------------------------------------------
describe('guardianGateBlocksGoLive', () => {
  const item = {
    item_network: 'blue_dot',
    item_domain: 'student',
    item_id: 'i1',
    created_by: 'u1',
    subject_birth_year: null,
  };
  const thisYear = new Date().getUTCFullYear();
  const minorProfile = { ...item, subject_birth_year: thisYear - 10 };

  it('never blocks on a non-gated domain (no age query at all)', async () => {
    const { exec, rec } = makeExec();
    await expect(guardianGateBlocksGoLive(exec, item)).resolves.toBe(false);
    expect(rec.selectWheres).toHaveLength(0);
  });

  it('fails closed when the ward has no stored age', async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue } = makeExec();
    queue.push([{ age: null }]);

    await expect(guardianGateBlocksGoLive(exec, item)).resolves.toBe(true);
  });

  it('fails closed when the ward row is missing entirely', async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec } = makeExec();

    await expect(guardianGateBlocksGoLive(exec, item)).resolves.toBe(true);
  });

  it('never blocks a proven adult', async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([{ age: 25 }]);

    await expect(guardianGateBlocksGoLive(exec, item)).resolves.toBe(false);
    expect(rec.selectWheres).toHaveLength(1); // no consent lookup for an adult
  });

  it('blocks a minor with no source=guardian profile_creation row', async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([{ age: 15 }]);
    queue.push([]);

    await expect(guardianGateBlocksGoLive(exec, item)).resolves.toBe(true);
    // The consent lookup is source-scoped: a self row must not satisfy the gate.
    expect(JSON.stringify(rec.selectWheres[1])).toContain('guardian');
  });

  it('allows a minor once a guardian row exists', async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue } = makeExec();
    queue.push([{ age: 15 }]);
    queue.push([{ decision: 'given' }]);

    await expect(guardianGateBlocksGoLive(exec, item)).resolves.toBe(false);
  });

  it("blocks a minor's profile under an adult owner until a guardian row is on the item", async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([{ age: 40, createdBy: 'account:g1' }]);
    queue.push([]);

    await expect(guardianGateBlocksGoLive(exec, minorProfile)).resolves.toBe(true);
    expect(rec.selectWheres).toHaveLength(2);
    const where = JSON.stringify(rec.selectWheres[1]);
    expect(where).toContain('guardian');
    expect(where).toContain('i1');
    // Looked up by item, not by user: older guardian rows carry the ward's id.
    expect(where).not.toContain('user_id');
  });

  it("allows a minor's profile once a guardian row exists on the item", async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue } = makeExec();
    queue.push([{ age: 40, createdBy: 'account:g1' }]);
    queue.push([{ decision: 'given' }]);

    await expect(guardianGateBlocksGoLive(exec, minorProfile)).resolves.toBe(false);
  });

  it("allows a minor's profile owned by a backfill-created guardian with no age", async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue } = makeExec();
    queue.push([{ age: null, createdBy: 'service:backfill-1095' }]);
    queue.push([{ decision: 'given' }]);

    await expect(guardianGateBlocksGoLive(exec, minorProfile)).resolves.toBe(false);
  });

  it("blocks a minor's profile whose owner is not a known adult, even with a guardian row", async () => {
    guardianConsentRequired.mockReturnValue(true);
    {
      const { exec, queue, rec } = makeExec();
      queue.push([{ age: null, createdBy: 'account:g1' }]);
      queue.push([]); // no adult_declaration
      queue.push([{ decision: 'given' }]);

      await expect(guardianGateBlocksGoLive(exec, minorProfile)).resolves.toBe(true);
      expect(rec.selectWheres).toHaveLength(2);
    }
    {
      const { exec, queue, rec } = makeExec();
      queue.push([{ age: 15, createdBy: 'account:g1' }]);
      queue.push([{ decision: 'given' }]);

      await expect(guardianGateBlocksGoLive(exec, minorProfile)).resolves.toBe(true);
      expect(rec.selectWheres).toHaveLength(1);
    }
  });

  it("allows a minor's profile whose unknown-age owner recorded an adult_declaration", async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue } = makeExec();
    queue.push([{ id: 'g1', age: null, createdBy: 'account:g1' }]);
    queue.push([{ id: 'd1' }]); // adult_declaration
    queue.push([{ decision: 'given' }]); // guardian profile_creation row

    await expect(guardianGateBlocksGoLive(exec, minorProfile)).resolves.toBe(false);
  });

  it('a profile whose subject is now an adult falls back to the owner age', async () => {
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([{ age: 40 }]);

    await expect(
      guardianGateBlocksGoLive(exec, { ...item, subject_birth_year: thisYear - 30 }),
    ).resolves.toBe(false);
    expect(rec.selectWheres).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
const draftItem = {
  item_id: 'i1',
  item_network: 'blue_dot',
  item_domain: 'student',
  item_type: 'profile_1.0',
  item_schema_url: 'https://cfg.test/schema/profile_1.0',
  item_state: { name: 'Asha' },
  item_private_state: '',
  lifecycle_status: 'draft',
  created_by: 'u1',
};

describe('promoteItemOnProfileConsent', () => {
  it('promotes a complete draft to live', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue, rec } = makeExec();
    queue.push([draftItem]);
    queue.push([{ item_id: 'i1' }]); // the draft-only UPDATE flipped it

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).resolves.toEqual({ promoted: true, blockedByLiveLimit: false });
    expect(rec.updates[0].set).toMatchObject({ lifecycle_status: 'live', updated_by: 'account:test', version: expect.anything() });
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ current_status: 'draft', consent_accepted: true }),
    );
  });

  it('returns false when the item does not exist', async () => {
    const { exec, rec } = makeExec();
    await expect(promoteItemOnProfileConsent(exec, 'missing', 'account:test')).resolves.toEqual({ promoted: false, blockedByLiveLimit: false });
    expect(rec.updates).toHaveLength(0);
  });

  it('leaves a paused item alone (paused is sticky)', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([{ ...draftItem, lifecycle_status: 'paused' }]);

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).resolves.toEqual({ promoted: false, blockedByLiveLimit: false });
    expect(rec.updates).toHaveLength(0);
    expect(classify_item).not.toHaveBeenCalled();
  });

  it('returns false when the item is still incomplete', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'draft' });
    const { exec, queue, rec } = makeExec();
    queue.push([draftItem]);

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).resolves.toEqual({ promoted: false, blockedByLiveLimit: false });
    expect(rec.updates).toHaveLength(0);
  });

  it('decrypts the private blob and classifies against the merged full state', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue } = makeExec();
    queue.push([{ ...draftItem, item_private_state: 'enc:{"phone":"999"}' }]);

    await promoteItemOnProfileConsent(exec, 'i1', 'account:test');

    expect(decryptPiiBlob).toHaveBeenCalledWith('enc:{"phone":"999"}', 'pii-key');
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ merged_state: { name: 'Asha', phone: '999' } }),
    );
  });

  it('folds the U18 guardian block into consent_accepted=false, keeping a gated minor draft', async () => {
    // Under the config-driven gates model the guardian check is folded into
    // consent_accepted (not a separate post-classify override). A gated minor
    // with no guardian row → consent_accepted:false → the consent_required gate
    // fails → the real classifier returns draft (mocked here) → promote is a no-op.
    classify_item.mockReturnValue({ lifecycle_status: 'draft' });
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([draftItem]);
    queue.push([{ age: 15 }]);
    queue.push([]); // no guardian consent row

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).resolves.toEqual({ promoted: false, blockedByLiveLimit: false });
    expect(rec.updates).toHaveLength(0);
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ consent_accepted: false }),
    );
  });
});

describe('promoteItemOnProfileConsent — live limit', () => {
  it('does nothing when the item went live while it waited for the lock (double submit)', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 2, total: 3 } }],
    });
    const { exec, queue, rec } = makeExec();
    queue.push([draftItem]);
    queue.push([{ n: 2 }]); // live count now full: the other request took the slot
    queue.push([{ lifecycle_status: 'live' }]); // ...with this very item

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).resolves.toEqual({
      promoted: false,
      blockedByLiveLimit: false,
    });
    expect(classify_item).not.toHaveBeenCalled();
    expect(rec.updates).toHaveLength(0);
  });

  it('never turns a profile retired meanwhile back into live (draft-only UPDATE)', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue, rec } = makeExec();
    queue.push([draftItem]);
    queue.push([]); // the UPDATE matched nothing: the row is no longer a draft

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).resolves.toEqual({
      promoted: false,
      blockedByLiveLimit: false,
    });
    expect(JSON.stringify(rec.updates[0].where)).toContain('draft');
  });

  it('throws instead of reporting the limit when the limits cannot be re-read', async () => {
    const cfg = { domains: [{ id: 'student', profile_limits: { live: 5, total: 9 } }] };
    getNetworkConfigById
      .mockResolvedValueOnce(cfg) // resolveGoLiveGates
      .mockRejectedValueOnce(new Error('config down')); // resolveLiveSlotFree
    const { exec, queue, rec } = makeExec();
    queue.push([draftItem]);

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).rejects.toThrow('config down');
    expect(classify_item).not.toHaveBeenCalled();
    expect(rec.updates).toHaveLength(0);
  });

  it('reports a complete draft the live limit kept in draft', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 1, total: 3 } }],
    });
    classify_item.mockReturnValue({ lifecycle_status: 'draft', failed_gates: ['live_limit'] });
    const { exec, queue, rec } = makeExec();
    queue.push([draftItem]);
    queue.push([{ n: 1 }]); // live count: limit reached
    queue.push([{ lifecycle_status: 'draft' }]); // status re-read under the lock

    await expect(promoteItemOnProfileConsent(exec, 'i1', 'account:test')).resolves.toEqual({
      promoted: false,
      blockedByLiveLimit: true,
    });
    expect(rec.updates).toHaveLength(0);
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({
        gates: ['schema_required', 'live_limit'],
        live_slot_free: false,
      }),
    );
  });
});

describe('recordGuardianProfileConsentAndPromote', () => {
  const versions = { profile_creation: 2, terms: 3, privacy: 4, guardian_declaration: 5 };

  it('writes the item-level u18 documents and the guardian profile_creation row, then promotes', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue, rec } = makeExec();
    queue.push([]); // the ledger insert's returning()
    queue.push([draftItem]);
    queue.push([{ item_id: 'i1' }]); // the draft-only UPDATE flipped it

    const promoted = await recordGuardianProfileConsentAndPromote(exec, {
      actor: 'account:test',
      userId: 'u1',
      itemId: 'i1',
      network: 'blue_dot',
      versions,
    });

    expect(promoted).toEqual({ promoted: true, blockedByLiveLimit: false });
    expect(rec.inserts).toHaveLength(1);
    const rows = rec.inserts[0].values as unknown as Array<Record<string, unknown>>;
    expect(rows.map((r) => [r.consentCategory, r.level, r.itemId, r.source, r.documentVersion])).toEqual([
      ['terms', 'item', 'i1', 'guardian', 3],
      ['privacy', 'item', 'i1', 'guardian', 4],
      ['guardian_declaration', 'item', 'i1', 'guardian', 5],
      [undefined, undefined, 'i1', 'guardian', undefined],
    ]);
    expect(rows.slice(0, 3).every((r) => JSON.stringify(r.metadata) === '{"variant":"u18"}')).toBe(true);
    expect(rows.every((r) => r.givenBy === 'guardian' && r.actorAccountId === 'test' && r.decision === 'given')).toBe(true);
    // A repeat guardian acceptance adds rows: nothing is updated in place.
    expect(rec.conflicts).toHaveLength(0);
    expect(rec.updates[0].set).toMatchObject({ lifecycle_status: 'live' });
  });

  it('returns false when the item cannot be promoted, without failing the writes', async () => {
    const { exec, rec } = makeExec();

    await expect(
      recordGuardianProfileConsentAndPromote(exec, {
        actor: 'account:test',
        userId: 'u1',
        itemId: 'gone',
        network: 'blue_dot',
        versions,
      }),
    ).resolves.toEqual({ promoted: false, blockedByLiveLimit: false });
    expect(rec.inserts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
const existingItem = {
  item_id: 'i1',
  item_network: 'blue_dot',
  item_domain: 'student',
  item_type: 'profile_1.0',
  item_schema_url: 'https://cfg.test/schema/profile_1.0',
  item_state: { name: 'Asha' },
  item_private_state: '',
  lifecycle_status: 'draft',
  created_by: 'u1',
  item_locations: [] as ItemLocation[],
};

const updatedRow = { item_id: 'i1', lifecycle_status: 'draft' };

describe('updateItemInternal — ownership scoping', () => {
  it('scopes a non-admin update on created_by as well as the item id', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, {}, { actor: 'account:test' });

    expect(rec.updates[0].where).toEqual({
      op: 'and',
      conds: [
        { op: 'eq', col: 'items.item_id', val: 'i1' },
        { op: 'eq', col: 'items.created_by', val: 'u1' },
      ],
    });
  });

  it('scopes an admin update on the item id only', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'admin', true, {}, { actor: 'account:test' });

    expect(rec.updates[0].where).toEqual({ op: 'eq', col: 'items.item_id', val: 'i1' });
  });

  it('only touches the row metadata when neither state nor locations are supplied', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([updatedRow]);

    const res = await updateItemInternal(exec, 'i1', 'u1', false, {}, { actor: 'account:test' });

    expect(Object.keys(rec.updates[0].set)).toEqual(['updated_at', 'updated_by', 'version']);
    expect(rec.updates[0].set.updated_by).toBe('account:test');
    expect(rec.selectWheres).toHaveLength(0); // no pre-read needed
    expect(res.row).toEqual(updatedRow);
  });

  it('404 ITEM_NOT_FOUND_OR_FORBIDDEN when the update returns no row', async () => {
    const { exec } = makeExec();

    await expect(updateItemInternal(exec, 'i1', 'u1', false, {}, { actor: 'account:test' })).rejects.toMatchObject({
      statusCode: 404,
      errorCode: 'ITEM_NOT_FOUND_OR_FORBIDDEN',
    });
  });

  it('404 ITEM_NOT_FOUND_OR_FORBIDDEN when the pre-read finds nothing', async () => {
    const { exec } = makeExec();

    await expect(
      updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'B' } }, { actor: 'account:test' }),
    ).rejects.toMatchObject({ statusCode: 404, errorCode: 'ITEM_NOT_FOUND_OR_FORBIDDEN' });
  });
});

describe('updateItemInternal — state edits', () => {
  it('reports blockedByLiveLimit for a draft the live limit keeps in draft', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 1, total: 3 } }],
    });
    classify_item.mockReturnValue({ lifecycle_status: 'draft', failed_gates: ['live_limit'] });
    const { exec, queue } = makeExec();
    queue.push([existingItem]);
    queue.push([{ n: 1 }]); // live count: limit reached
    queue.push([{ lifecycle_status: 'draft' }]); // status re-read under the lock
    queue.push([updatedRow]);

    const res = await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'B' } }, { actor: 'account:test' });

    expect(res.blockedByLiveLimit).toBe(true);
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ live_slot_free: false }),
    );
  });

  it('reports changed:false when the save leaves fields and status as they were', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'draft' });
    const { exec, queue } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    const res = await updateItemInternal(exec, 'i1', 'u1', false, {
      item_state: { ...existingItem.item_state },
    }, { actor: 'account:test' });

    expect(res.changed).toBe(false);
  });

  it('reports changed:true when an unchanged draft goes live', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    const res = await updateItemInternal(exec, 'i1', 'u1', false, {
      item_state: { ...existingItem.item_state },
    }, { actor: 'account:test' });

    expect(res.changed).toBe(true);
  });

  it('reports changed:true when a field changed', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'draft' });
    const { exec, queue } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    const res = await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'Zed' } }, { actor: 'account:test' });

    expect(res.changed).toBe(true);
  });

  it('409 ITEM_CHANGED when the draft moved on while waiting for the lock (never overwrite)', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 1, total: 3 } }],
    });
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([{ n: 0 }]);
    queue.push([{ lifecycle_status: 'retired' }]); // retired by a concurrent request

    await expect(
      updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'B' } }, { actor: 'account:test' }),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'ITEM_CHANGED' });
    expect(rec.updates).toHaveLength(0);
  });

  it('409 ITEM_CHANGED when the write finds the item no longer in the status it read', async () => {
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue, rec } = makeExec();
    queue.push([{ ...existingItem, lifecycle_status: 'live' }]);
    queue.push([]); // the guarded UPDATE matched nothing: paused or retired meanwhile

    await expect(
      updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'B' } }, { actor: 'account:test' }),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'ITEM_CHANGED' });
    expect(JSON.stringify(rec.updates[0].where)).toContain('items.lifecycle_status');
  });

  it('does not count live slots when editing an already-live profile', async () => {
    getNetworkConfigById.mockResolvedValue({
      domains: [{ id: 'student', profile_limits: { live: 1, total: 3 } }],
    });
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue, rec } = makeExec();
    queue.push([{ ...existingItem, lifecycle_status: 'live' }]);
    queue.push([updatedRow]);

    const res = await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'B' } }, { actor: 'account:test' });

    expect(res.blockedByLiveLimit).toBe(false);
    expect(rec.executes).toHaveLength(0); // no advisory lock taken
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ live_slot_free: undefined }),
    );
  });

  it('409 ITEM_RETIRED — a retired item can never be re-edited (retire is terminal)', async () => {
    const { exec, queue } = makeExec();
    queue.push([{ ...existingItem, lifecycle_status: 'retired' }]);

    await expect(
      updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'B' } }, { actor: 'account:test' }),
    ).rejects.toMatchObject({ statusCode: 409, errorCode: 'ITEM_RETIRED' });
    expect(encryptPiiBlob).not.toHaveBeenCalled();
  });

  it('merges the partial update over the decrypted prior full state', async () => {
    const { exec, queue } = makeExec();
    queue.push([{ ...existingItem, item_private_state: 'enc:{"phone":"111"}' }]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'Bee' } }, { actor: 'account:test' });

    expect(decryptPiiBlob).toHaveBeenCalledWith('enc:{"phone":"111"}', 'pii-key');
    expect(validateAgainstJsonSchema).toHaveBeenCalledWith(
      { required: ['name'] },
      { name: 'Bee', phone: '111' },
      'item_state',
      { allowAdditionalProperties: false, ignoredKeys: ['name'] },
    );
  });

  it('400 INVALID_ITEM_STATE carries the per-field map from a schema failure', async () => {
    const { JsonSchemaValidationError } =
      await vi.importActual<typeof import('@dpg/schemas')>('@dpg/schemas/network_workflow');
    validateAgainstJsonSchema.mockImplementation(() => {
      throw new JsonSchemaValidationError('item_state', { ncsJobId: 'is not an allowed field' }, []);
    });
    const { exec, queue } = makeExec();
    queue.push([existingItem]);

    await expect(
      updateItemInternal(exec, 'i1', 'u1', false, { item_state: { ncsJobId: 'x' } }, { actor: 'account:test' }),
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'INVALID_ITEM_STATE',
      message: 'Invalid item_state: ncsJobId: is not an allowed field',
      details: { fields: { ncsJobId: 'is not an allowed field' } },
    });
  });

  it('400 INVALID_ITEM_STATE when the merged state fails validation', async () => {
    validateAgainstJsonSchema.mockImplementation(() => {
      throw new Error('bad name');
    });
    const { exec, queue } = makeExec();
    queue.push([existingItem]);

    await expect(
      updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 7 } }, { actor: 'account:test' }),
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'INVALID_ITEM_STATE',
      message: 'bad name',
    });
  });

  it('409 REQUIRED_FIELD_LOCKED_WHILE_LIVE when a live item would lose a required field', async () => {
    const { exec, queue } = makeExec();
    queue.push([{ ...existingItem, lifecycle_status: 'live' }]);

    await expect(
      updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: '' } }, { actor: 'account:test' }),
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: 'REQUIRED_FIELD_LOCKED_WHILE_LIVE',
    });
  });

  it('allows blanking a required field while still draft (latch is live-only)', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: '' } }, { actor: 'account:test' });

    expect(rec.updates).toHaveLength(1);
  });

  it('re-masks + re-encrypts the private blob on a state edit', async () => {
    splitItemStateByPrivacy.mockReturnValue({
      publicState: { name: 'Bee' },
      privateState: { phone: '222' },
    });
    maskPrivateState.mockReturnValue({ phone: '***' });
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'Bee' } }, { actor: 'account:test' });

    expect(rec.updates[0].set.item_state).toEqual({ name: 'Bee', phone: '***' });
    expect(rec.updates[0].set.item_private_state).toBe('enc:{"phone":"222"}');
  });

  it('clears the private blob when no private fields remain', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'Bee' } }, { actor: 'account:test' });

    expect(rec.updates[0].set.item_private_state).toBe('');
  });

  it('takes the classifier lifecycle when the guardian gate does not apply', async () => {
    hasAcceptedProfileConsent.mockResolvedValue(true);
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'Bee' } }, { actor: 'account:test' });

    expect(rec.updates[0].set.lifecycle_status).toBe('live');
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ current_status: 'draft', consent_accepted: true }),
    );
  });

  it('keeps a gated minor draft even though a self-consent row exists (#311)', async () => {
    // A source-agnostic self-consent row must NOT satisfy the gate for a gated
    // minor: the guardian block folds into consent_accepted:false, so the gate
    // fails and the real classifier stays draft (mocked here).
    hasAcceptedProfileConsent.mockResolvedValue(true);
    classify_item.mockReturnValue({ lifecycle_status: 'draft' });
    guardianConsentRequired.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([{ age: 15 }]);
    queue.push([]); // no guardian row
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'Bee' } }, { actor: 'account:test' });

    expect(rec.updates[0].set.lifecycle_status).toBe('draft');
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ consent_accepted: false }),
    );
  });

  it('re-runs the gate on edit and keeps an already-live item live', async () => {
    // The config-driven model re-runs classify on every state edit (no
    // live-skip); the live-latch guards required-field removal. A live item
    // whose consent is satisfied (adult / non-gated → guardian never blocks)
    // stays live.
    hasAcceptedProfileConsent.mockResolvedValue(true);
    classify_item.mockReturnValue({ lifecycle_status: 'live' });
    guardianConsentRequired.mockReturnValue(false);
    const { exec, queue, rec } = makeExec();
    queue.push([{ ...existingItem, lifecycle_status: 'live' }]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { name: 'Bee' } }, { actor: 'account:test' });

    expect(rec.updates[0].set.lifecycle_status).toBe('live');
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ current_status: 'live', consent_accepted: true }),
    );
  });
});

describe('updateItemInternal — location precedence', () => {
  beforeEach(() => {
    findLocationOutsideCountry.mockResolvedValue(null);
  });

  it('rejects explicit client coords outside the country with LOCATION_OUTSIDE_COUNTRY (#789)', async () => {
    findLocationOutsideCountry.mockResolvedValue({ lat: 23.81, lng: 90.41 });
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    const err = await updateItemInternal(exec, 'i1', 'u1', false, {
      item_locations: [{ lat: 23.81, lng: 90.41 }],
    }, { actor: 'account:test' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ItemServiceError);
    expect(err).toMatchObject({
      statusCode: 400,
      errorCode: 'LOCATION_OUTSIDE_COUNTRY',
      message: 'Location 23.81, 90.41 is outside the allowed region (IN).',
    });
    expect(rec.updates).toHaveLength(0);
  });

  it('does not re-check coords echoed back unchanged, so legacy points keep saving (#789)', async () => {
    const stored = [{ lat: 23.81, lng: 90.41 }];
    const { exec, queue } = makeExec();
    queue.push([{ ...existingItem, item_locations: stored }]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_locations: stored }, { actor: 'account:test' });

    expect(findLocationOutsideCountry).not.toHaveBeenCalled();
  });

  it('explicit client coords win and are jittered for a private field', async () => {
    isLocationFieldPrivate.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, {
      item_locations: [{ lat: 12.9, lng: 77.6 }],
    }, { actor: 'account:test' });

    expect(rec.updates[0].set.item_locations).toEqual([{ lat: 12.901, lng: 77.6 }]);
  });

  it('never re-jitters coords the caller echoed back unchanged', async () => {
    isLocationFieldPrivate.mockReturnValue(true);
    const stored = [{ lat: 12.901, lng: 77.6 }];
    const { exec, queue, rec } = makeExec();
    queue.push([{ ...existingItem, item_locations: stored }]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, {
      item_locations: [{ lat: 12.901, lng: 77.6 }],
    }, { actor: 'account:test' });

    expect(rec.updates[0].set.item_locations).toBe(stored);
    expect(jitterCoordinate).not.toHaveBeenCalled();
  });

  it('an empty coords array is NOT explicit — locations stay untouched', async () => {
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_locations: [] }, { actor: 'account:test' });

    expect(rec.updates[0].set).not.toHaveProperty('item_locations');
  });

  it('wipes coords when the primary address was cleared', async () => {
    primaryAddressChanged.mockReturnValue(true);
    isPrimaryAddressBlank.mockReturnValue(true);
    const { exec, queue, rec } = makeExec();
    queue.push([{ ...existingItem, item_locations: [{ lat: 1, lng: 2 }] }]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { address: '' } }, { actor: 'account:test' });

    expect(rec.updates[0].set.item_locations).toEqual([]);
    expect(geocodeLocationsFromState).not.toHaveBeenCalled();
  });

  it('re-geocodes a changed non-blank address', async () => {
    primaryAddressChanged.mockReturnValue(true);
    geocodeLocationsFromState.mockResolvedValue([{ lat: 13, lng: 78, label: 'BLR' }]);
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { address: 'MG Road' } }, { actor: 'account:test' });

    expect(rec.updates[0].set.item_locations).toEqual([{ lat: 13, lng: 78, label: 'BLR' }]);
  });

  it('preserves existing coords when geocoding fails to resolve anything', async () => {
    primaryAddressChanged.mockReturnValue(true);
    geocodeLocationsFromState.mockResolvedValue([]);
    const { exec, queue, rec } = makeExec();
    queue.push([{ ...existingItem, item_locations: [{ lat: 1, lng: 2 }] }]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_state: { address: 'MG Road' } }, { actor: 'account:test' });

    expect(rec.updates[0].set).not.toHaveProperty('item_locations');
  });

  it('does not geocode when only locations changed (no address edit to detect)', async () => {
    primaryAddressChanged.mockReturnValue(true); // ignored: item_state absent
    const { exec, queue, rec } = makeExec();
    queue.push([existingItem]);
    queue.push([updatedRow]);

    await updateItemInternal(exec, 'i1', 'u1', false, { item_locations: [] }, { actor: 'account:test' });

    expect(geocodeLocationsFromState).not.toHaveBeenCalled();
    expect(primaryAddressChanged).not.toHaveBeenCalled();
    expect(rec.updates[0].set).not.toHaveProperty('item_locations');
  });
});

describe('ItemServiceError', () => {
  it('carries the HTTP status and machine-readable error code', () => {
    const err = new ItemServiceError(409, 'ITEM_RETIRED', 'nope');
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(409);
    expect(err.errorCode).toBe('ITEM_RETIRED');
    expect(err.message).toBe('nope');
  });
});

describe('liveLimitMessage', () => {
  it('adds nothing when the live limit did not hold the profile back', () => {
    expect(liveLimitMessage({ blockedByLiveLimit: false })).toEqual({});
  });

  it('names the one profile for a write about a single profile', () => {
    expect(liveLimitMessage({ blockedByLiveLimit: true })).toEqual({
      message:
        'Live profile limit reached. This profile has been saved as a draft. Pause or retire any live profile to publish it.',
    });
  });

  it('speaks of several drafts for a write that names no profile', () => {
    expect(liveLimitMessage({ blockedByLiveLimit: true }, false)).toEqual({
      message:
        'Live profile limit reached. Some profiles have stayed as drafts. Pause or retire any live profile to publish them.',
    });
  });
});

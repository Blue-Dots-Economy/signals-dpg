import { describe, it, expect, vi, beforeEach } from 'vitest';

// --- mocks (hoisted) -------------------------------------------------------
// Everything the shared create touches is mocked. Cases carried over from the
// removed POST /item/create suite (signals-dpg#1105); the route is now
// POST /items, which decides the owner and calls `createProfile`.
const {
  dbState,
  txInsertValues,
  ensureItemPartition,
  resolveConsentVersion,
  invalidateItemFetchCache,
  publishItemEvent,
  createItemInternal,
  dispatchItemLifecycleNotification,
  resolveGoLiveGates,
  resolveLocationsForCreate,
  assertSuppliedLocationsInCountry,
  getWardAge,
  guardianConsentRequired,
  getNetworkConfigById,
  FakeDrizzleQueryError,
  FakeDatabaseError,
  FakeItemServiceError,
} = vi.hoisted(() => {
  class FakeDrizzleQueryError extends Error {
    override cause: unknown;
    constructor(cause: unknown) {
      super('drizzle query failed');
      this.cause = cause;
    }
  }
  class FakeDatabaseError extends Error {
    code: string;
    constructor(code: string) {
      super(`pg ${code}`);
      this.code = code;
    }
  }
  class FakeItemServiceError extends Error {
    statusCode: number;
    errorCode: string;
    details?: Record<string, unknown>;
    constructor(
      statusCode: number,
      errorCode: string,
      message: string,
      details?: Record<string, unknown>,
    ) {
      super(message);
      this.statusCode = statusCode;
      this.errorCode = errorCode;
      this.details = details;
    }
  }
  return {
    // Resettable failure flags, so an override never leaks into a later test.
    dbState: {
        txFailWith: null as Error | null,
      consentInsertFailWith: null as Error | null,
    },
    txInsertValues: vi.fn((_v: Record<string, unknown>) => undefined),
    ensureItemPartition: vi.fn(),
    resolveConsentVersion: vi.fn(),
    invalidateItemFetchCache: vi.fn(),
    publishItemEvent: vi.fn(),
    createItemInternal: vi.fn(),
    dispatchItemLifecycleNotification: vi.fn(),
    resolveGoLiveGates: vi.fn(),
    resolveLocationsForCreate: vi.fn(),
    assertSuppliedLocationsInCountry: vi.fn(),
    getWardAge: vi.fn(),
    guardianConsentRequired: vi.fn(),
    getNetworkConfigById: vi.fn(),
    FakeDrizzleQueryError,
    FakeDatabaseError,
    FakeItemServiceError,
  };
});

const txExecuted: unknown[] = [];
const order: string[] = [];


// The ledger, passed through to the mocked insert one row at a time.
vi.mock('@/services/consent/ledger', async () => {
  const { consent_record } = await import('@api/db/postgres/schema');
  type Exec = { insert: (t: unknown) => { values: (v: unknown) => Promise<unknown> } };
  return {
    recordConsent: async (exec: Exec, rows: unknown[]) => {
      for (const row of rows) await exec.insert(consent_record).values(row);
      return rows;
    },
  };
});

vi.mock('@/services/aggregator/default_aggregator', () => ({
  tagUserWithDefaultAggregator: async () => {
    order.push('tag');
    return { tagged: false };
  },
}));

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    // No `select` mock: the route runs no SELECT of its own. The domain-lock
    // lookup that used to live here moved into `createItemInternal`, which is
    // mocked in this file — its behaviour is covered in
    // `services/__tests__/item_service.test.ts`.
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      if (dbState.txFailWith) throw dbState.txFailWith;
      const tx = {
        insert: () => ({
          values: async (v: Record<string, unknown>) => {
            if (dbState.consentInsertFailWith) throw dbState.consentInsertFailWith;
            txInsertValues(v);
          },
        }),
        execute: async (q: unknown) => {
          txExecuted.push(q);
          return { rows: [] };
        },
      };
      return cb(tx);
    },
  },
}));

vi.mock('@api/db/postgres/schema', () => ({
  consent_record: { userId: 'cr.userId', itemId: 'cr.itemId' },
}));

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  DrizzleQueryError: FakeDrizzleQueryError,
  and: (...a: unknown[]) => a,
  eq: (...a: unknown[]) => a,
  sql: (...a: unknown[]) => a,
}));

vi.mock('@dpg/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/database')>()),
  DatabaseError: FakeDatabaseError,
  ensureItemPartition: (...a: unknown[]) => ensureItemPartition(...a),
}));

vi.mock('@/services/consent_version', () => ({
  resolveConsentVersion: (...a: unknown[]) => resolveConsentVersion(...a),
}));

vi.mock('@/utils/item_fetch_cache_invalidate', () => ({
  invalidateItemFetchCache: (...a: unknown[]) => invalidateItemFetchCache(...a),
}));

vi.mock('@/utils/publish_item_event', () => ({
  publishItemEvent: (...a: unknown[]) => publishItemEvent(...a),
}));

vi.mock('@/services/item_service', () => ({
  ItemServiceError: FakeItemServiceError,
  createItemInternal: (...a: unknown[]) => {
    order.push('createItem');
    return createItemInternal(...a);
  },
  resolveGoLiveGates: (...a: unknown[]) => resolveGoLiveGates(...a),
  assertSuppliedLocationsInCountry: (...a: unknown[]) => assertSuppliedLocationsInCountry(...a),
}));

// The create seam lazy-imports this; the mock intercepts the dynamic import.
vi.mock('@/notifications/notify_item_lifecycle', () => ({
  dispatchItemLifecycleNotification: (...a: unknown[]) => dispatchItemLifecycleNotification(...a),
}));

vi.mock('@/services/geocoding/resolve_locations_for_create', () => ({
  resolveLocationsForCreate: (...a: unknown[]) => resolveLocationsForCreate(...a),
}));

vi.mock('@/services/account_age', () => ({
  getAccountAge: (...a: unknown[]) => getWardAge(...a),
}));

vi.mock('@/services/minor', () => ({
  isMinor: (age: number) => age <= 18,
  guardianConsentRequired: (...a: unknown[]) => guardianConsentRequired(...a),
}));

vi.mock('@/network_configs', () => ({
  getNetworkConfigById: (...a: unknown[]) => getNetworkConfigById(...a),
}));

const { saveResponse, recordParticipantConsent } = vi.hoisted(() => ({
  saveResponse: vi.fn(),
  recordParticipantConsent: vi.fn(),
}));
vi.mock('@/services/idempotency', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/idempotency')>()),
  saveResponse: (...a: unknown[]) => saveResponse(...a),
}));
vi.mock('@/services/participant_consent', () => ({
  recordParticipantConsent: (...a: unknown[]) => recordParticipantConsent(...a),
}));

import {
  ConsentWriteError,
  createProfile,
  mapCreateItemError,
  selfCreateNeedsConsent,
  subjectFieldsError,
  subjectValuesError,
  type ProfileCreateInput,
} from '../_item_create';

const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
const OWNER = '11111111-1111-4111-8111-111111111111';
const THIS_YEAR = new Date().getUTCFullYear();

function baseBody(over: Record<string, unknown> = {}) {
  return {
    item_network: 'blue_dot',
    item_domain: 'student',
    item_type: 'profile_1.0',
    item_state: { name: 'Ada' },
    ...over,
  };
}

type Req = {
  user?: { id: string };
  headers?: Record<string, string>;
  acting_org?: { org_id: string; org_type: string };
  service_client_id?: string;
  forwarded_user?: { user_id: string };
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const req = (r: Req = {}): any => ({ log, headers: {}, user: { id: OWNER }, ...r });

async function create(
  body: Record<string, unknown> = baseBody(),
  over: Partial<ProfileCreateInput<unknown>> = {},
  r: Req = {},
) {
  return createProfile(req(r), {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    body: body as any,
    ownerId: OWNER,
    consentUserId: OWNER,
    consent: { kind: 'self' },
    idemScope: null,
    response: async (_tx, c) => ({ item_id: c.itemId, lifecycle_status: c.lifecycleStatus }),
    ...over,
  });
}

/** The argument object handed to createItemInternal. */
const createPayload = () => createItemInternal.mock.calls[0]?.[1] as Record<string, unknown>;

beforeEach(() => {
  dbState.txFailWith = null;
  dbState.consentInsertFailWith = null;
  txExecuted.length = 0;
  order.length = 0;
  vi.clearAllMocks();
  ensureItemPartition.mockResolvedValue(undefined);
  resolveLocationsForCreate.mockResolvedValue([]);
  assertSuppliedLocationsInCountry.mockResolvedValue(undefined);
  resolveConsentVersion.mockResolvedValue(3);
  resolveGoLiveGates.mockResolvedValue(['schema_required', 'consent_required']);
  guardianConsentRequired.mockReturnValue(false);
  getNetworkConfigById.mockResolvedValue({ id: 'blue_dot' });
  getWardAge.mockResolvedValue(30);
  saveResponse.mockResolvedValue(undefined);
  createItemInternal.mockResolvedValue({ itemId: 'item-1', itemType: 'profile_1.0', lifecycleStatus: 'live', blockedByLiveLimit: false, contactsAdded: [] });
  publishItemEvent.mockResolvedValue(undefined);
  invalidateItemFetchCache.mockResolvedValue(undefined);
  dispatchItemLifecycleNotification.mockResolvedValue(undefined);
  recordParticipantConsent.mockResolvedValue({ promoted: false, blockedByLiveLimit: false });
});

describe('selfCreateNeedsConsent', () => {
  it('needs consent when the domain gates on it and a version is configured', async () => {
    expect(await selfCreateNeedsConsent(baseBody() as never)).toBe(true);
  });
  it('does not when no profile_creation consent is configured', async () => {
    resolveConsentVersion.mockResolvedValue(null);
    expect(await selfCreateNeedsConsent(baseBody() as never)).toBe(false);
  });
  it('does not when the domain does not gate on consent_required (#344)', async () => {
    resolveGoLiveGates.mockResolvedValue(['schema_required']);
    expect(await selfCreateNeedsConsent(baseBody() as never)).toBe(false);
    expect(resolveConsentVersion).not.toHaveBeenCalled();
  });
});

describe("subject fields (a guardian creating a minor's profile)", () => {
  const minor = (over: Record<string, unknown> = {}) => baseBody({ subject_birth_year: THIS_YEAR - 12, ...over }) as never;
  beforeEach(() => guardianConsentRequired.mockReturnValue(true));

  it('no subject fields: nothing to refuse', async () => {
    expect(await subjectFieldsError(req(), baseBody() as never, false)).toBeNull();
  });

  it('400 SUBJECT_BIRTH_YEAR_REQUIRED for a subject contact without a birth year', async () => {
    const body = baseBody({ subject_contact: { phone: '+919999999999' } }) as never;
    expect((await subjectFieldsError(req(), body, false))?.body.error).toBe('SUBJECT_BIRTH_YEAR_REQUIRED');
    expect((await subjectValuesError(body))?.status).toBe(400);
  });

  it('accepts a guardian in their own session', async () => {
    expect(await subjectFieldsError(req(), minor(), false)).toBeNull();
  });

  it('accepts a subject aged 18 this year (the same rule as the gate)', async () => {
    expect(await subjectFieldsError(req(), minor({ subject_birth_year: THIS_YEAR - 18 }), false)).toBeNull();
  });

  it.each<[string, Req, boolean]>([
    ['an admin api-key caller', {}, true],
    ['an api-key caller', { headers: { 'x-api-key': 'k' } }, false],
    ['a service caller', { service_client_id: 'svc' }, false],
    ['a forwarded coordinator', { forwarded_user: { user_id: 'coord' } }, false],
  ])('422 U18_NOT_ALLOWED from %s', async (_name, r, admin) => {
    const out = await subjectFieldsError(req(r), minor(), admin);
    expect(out).toMatchObject({ status: 422, body: { error: 'U18_NOT_ALLOWED' } });
  });

  it('422 SUBJECT_NOT_ALLOWED_ON_DOMAIN on a domain without guardian consent', async () => {
    guardianConsentRequired.mockReturnValue(false);
    expect((await subjectFieldsError(req(), minor(), false))?.body.error).toBe('SUBJECT_NOT_ALLOWED_ON_DOMAIN');
  });

  it.each([
    ['not a minor', THIS_YEAR - 30],
    ['in the future', THIS_YEAR + 1],
  ])('422 INVALID_SUBJECT_BIRTH_YEAR for a year %s', async (_n, year) => {
    expect((await subjectValuesError(minor({ subject_birth_year: year })))?.body.error).toBe('INVALID_SUBJECT_BIRTH_YEAR');
  });
});

describe('createProfile — storage and server-owned fields', () => {
  it('PARTITION_SETUP_FAILED outcome when ensureItemPartition throws, nothing created', async () => {
    ensureItemPartition.mockRejectedValue(new Error('ddl failed'));
    expect(await create()).toEqual({ ok: false, reason: 'partition_failed' });
    expect(createItemInternal).not.toHaveBeenCalled();
  });

  it('a supplied coordinate outside the country fails before anything is created (#789)', async () => {
    const err = new FakeItemServiceError(400, 'LOCATION_OUTSIDE_COUNTRY', 'outside');
    assertSuppliedLocationsInCountry.mockRejectedValue(err);
    expect(await create(baseBody({ item_locations: [{ lat: 0, lng: 0 }] }))).toEqual({ ok: false, reason: 'error', err });
    expect(createItemInternal).not.toHaveBeenCalled();
  });

  it('never forwards client-supplied item_instance_url / item_schema_url', async () => {
    await create(baseBody({ item_instance_url: 'http://evil', item_schema_url: 'http://evil/s.json' }));
    expect(createPayload()).not.toHaveProperty('item_instance_url');
    expect(createPayload()).not.toHaveProperty('item_schema_url');
  });

  it('defaults item_state to {} and uses server-resolved locations', async () => {
    resolveLocationsForCreate.mockResolvedValue([{ lat: 1, lng: 2 }]);
    await create(baseBody({ item_state: undefined }));
    expect(createPayload()).toMatchObject({ item_state: {}, item_locations: [{ lat: 1, lng: 2 }], created_by: OWNER });
  });

  it('writes the owner tag BEFORE the item is created and classified', async () => {
    await create();
    expect(order).toEqual(['tag', 'createItem']);
  });

  it('runs beforeInsert first in the transaction; its refusal creates nothing', async () => {
    const refusal = new FakeItemServiceError(409, 'PROFILE_LIMIT_REACHED', 'full', { limit_type: 'total' });
    const out = await create(baseBody(), { beforeInsert: async () => Promise.reject(refusal) });
    expect(out).toEqual({ ok: false, reason: 'error', err: refusal });
    expect(createItemInternal).not.toHaveBeenCalled();
  });

  it('passes custodian, source and the child identity through to the insert', async () => {
    guardianConsentRequired.mockReturnValue(true);
    await create(baseBody({ subject_birth_year: THIS_YEAR - 12, subject_contact: { phone: '+919999999999' } }), {
      custodian: { org_id: 'org-1', coordinator_id: 'c-1' },
      sourceId: 'src-1',
      subjectIdentity: { identityId: 'id-1', contactId: 'c-1' },
    });
    expect(createPayload()).toMatchObject({
      custodian: { org_id: 'org-1', coordinator_id: 'c-1' },
      source_id: 'src-1',
      subject_birth_year: THIS_YEAR - 12,
      subject_contact: { phone: '+919999999999' },
      subject_identity: { identityId: 'id-1', contactId: 'c-1' },
    });
  });

  it('omits the subject fields when the owner is the subject', async () => {
    await create(baseBody(), { subjectIdentity: { identityId: 'id-1', contactId: 'c-1' } });
    expect(createPayload()).not.toHaveProperty('subject_birth_year');
    expect(createPayload()).not.toHaveProperty('subject_identity');
  });

  it('stores the response for Idempotency-Key replay inside the transaction', async () => {
    const scope = { callerId: OWNER, route: 'items.create', key: 'k', requestHash: 'h' };
    const out = await create(baseBody(), { idemScope: scope as never });
    expect(saveResponse).toHaveBeenCalledWith(expect.anything(), scope, 201, { item_id: 'item-1', lifecycle_status: 'live' });
    expect(out).toMatchObject({ ok: true, body: { item_id: 'item-1' } });
  });

  it('rethrows a concurrent Idempotency-Key conflict for the key wrapper to answer', async () => {
    const conflict = Object.assign(new Error('dup'), { code: '23505', constraint: 'idempotency_key_pkey' });
    saveResponse.mockRejectedValue(conflict);
    await expect(create()).rejects.toBe(conflict);
  });
});

describe('createProfile — after commit', () => {
  it('publishes an upsert, sweeps the cache and notifies the owner', async () => {
    await create();
    expect(publishItemEvent).toHaveBeenCalledWith(
      { item_network: 'blue_dot', item_domain: 'student', item_type: 'profile_1.0', item_id: 'item-1', op: 'upsert' },
      log,
    );
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('blue_dot', 'student');
    await vi.waitFor(() => expect(dispatchItemLifecycleNotification).toHaveBeenCalled());
    expect(dispatchItemLifecycleNotification.mock.calls[0]![0]).toMatchObject({
      op: 'create',
      ownerId: OWNER,
      itemId: 'item-1',
      actingOrgType: null,
      lifecycleStatus: 'live',
    });
  });

  it('still succeeds when cache invalidation fails (warn only)', async () => {
    invalidateItemFetchCache.mockRejectedValue(new Error('redis down'));
    expect((await create()).ok).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'cache invalidation after create failed');
  });

  it('still succeeds when the create notification rejects (best-effort)', async () => {
    dispatchItemLifecycleNotification.mockRejectedValue(new Error('NS down'));
    expect((await create()).ok).toBe(true);
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'item-lifecycle notify (create) failed'));
  });

  it('a complete profile the live limit kept in draft sends no email', async () => {
    createItemInternal.mockResolvedValue({ itemId: 'item-1', itemType: 'profile_1.0', lifecycleStatus: 'draft', blockedByLiveLimit: true, contactsAdded: [] });
    await create();
    await new Promise((r) => setTimeout(r, 0));
    expect(dispatchItemLifecycleNotification).not.toHaveBeenCalled();
  });

  it('an aggregator create blocked by the live limit still sends the onboarding email', async () => {
    createItemInternal.mockResolvedValue({ itemId: 'item-1', itemType: 'profile_1.0', lifecycleStatus: 'draft', blockedByLiveLimit: true, contactsAdded: [] });
    await create(baseBody(), {}, { acting_org: { org_id: 'o', org_type: 'aggregator' } });
    await vi.waitFor(() =>
      expect(dispatchItemLifecycleNotification).toHaveBeenCalledWith(
        expect.objectContaining({ actingOrgType: 'aggregator', lifecycleStatus: 'draft' }),
        log,
      ),
    );
  });

  it('a publish failure after commit is reported as an error outcome', async () => {
    const boom = new Error('redis stream down');
    publishItemEvent.mockRejectedValue(boom);
    expect(await create()).toEqual({ ok: false, reason: 'error', err: boom });
  });
});

describe('createProfile — consent capture and U18 gating', () => {
  const consent = { consent: { brand: 'acme' } };

  it('a consenting self create classifies with consent and records the server-resolved version', async () => {
    await create(baseBody(consent));
    expect(createPayload()).toMatchObject({ consent_accepted: true });
    expect(resolveConsentVersion).toHaveBeenCalledWith({ network: 'blue_dot', brand: 'acme', category: 'profile_creation' });
    expect(txInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER, itemId: 'item-1', documentVersion: 3, brand: 'acme', consentCategory: 'profile_creation' }),
    );
  });

  it('records brand null when the consent block omits it', async () => {
    await create(baseBody({ consent: {} }));
    expect(txInsertValues).toHaveBeenCalledWith(expect.objectContaining({ brand: null }));
  });

  it('keys the consent row on consentUserId while the item is owned by ownerId', async () => {
    await create(baseBody(consent), { consentUserId: 'caller-1' });
    expect(createPayload()).toMatchObject({ created_by: OWNER });
    expect(txInsertValues).toHaveBeenCalledWith(expect.objectContaining({ userId: 'caller-1' }));
  });

  it('no consent block: stays unconsented and consults no guardian gate', async () => {
    await create();
    expect(createPayload()).toMatchObject({ consent_accepted: false });
    expect(getNetworkConfigById).not.toHaveBeenCalled();
    expect(txInsertValues).not.toHaveBeenCalled();
  });

  it("consent kind 'none' records nothing whatever the body sends", async () => {
    await create(baseBody(consent), { consent: { kind: 'none' } });
    expect(createPayload()).toMatchObject({ consent_accepted: false });
    expect(txInsertValues).not.toHaveBeenCalled();
    expect(recordParticipantConsent).not.toHaveBeenCalled();
  });

  it.each([
    ['a gated MINOR', 15],
    ['a gated user with an unknown age', null],
  ])('%s stays draft (fail-closed)', async (_n, age) => {
    guardianConsentRequired.mockReturnValue(true);
    getWardAge.mockResolvedValue(age);
    await create(baseBody(consent));
    expect(createPayload()).toMatchObject({ consent_accepted: false });
  });

  it('a gated PROVEN adult still self-promotes', async () => {
    guardianConsentRequired.mockReturnValue(true);
    await create(baseBody(consent));
    expect(createPayload()).toMatchObject({ consent_accepted: true });
  });

  it("a gated adult owner's consent does not promote a minor's profile", async () => {
    guardianConsentRequired.mockReturnValue(true);
    await create(baseBody({ ...consent, subject_birth_year: THIS_YEAR - 12 }));
    expect(createPayload()).toMatchObject({ consent_accepted: false });
    expect(getWardAge).not.toHaveBeenCalled();
  });

  it('ConsentWriteError (rolled back) when no profile_creation version is configured', async () => {
    resolveConsentVersion.mockResolvedValue(null);
    const out = await create(baseBody(consent));
    expect(out.ok === false && out.reason === 'error' && out.err).toBeInstanceOf(ConsentWriteError);
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('ConsentWriteError (item rolled back) when the consent insert throws', async () => {
    const cause = new Error('insert failed');
    dbState.consentInsertFailWith = cause;
    const out = await create(baseBody(consent));
    expect(out.ok === false && out.reason === 'error' && out.err).toBeInstanceOf(ConsentWriteError);
    expect(out).toMatchObject({ err: { message: 'consent write failed', cause } });
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('participant consent goes through the ledger path and may promote to live', async () => {
    createItemInternal.mockResolvedValue({ itemId: 'item-1', itemType: 'profile_1.0', lifecycleStatus: 'draft', blockedByLiveLimit: false, contactsAdded: [] });
    recordParticipantConsent.mockResolvedValue({ promoted: true, blockedByLiveLimit: false });
    const out = await create(baseBody(consent), { consent: { kind: 'participant', channel: 'voice' } as never });
    expect(recordParticipantConsent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: OWNER, itemId: 'item-1', brand: null, channel: 'voice' }),
    );
    expect(out).toMatchObject({ ok: true, created: { lifecycleStatus: 'live' } });
    expect(txInsertValues).not.toHaveBeenCalled();
  });

  it('participant consent the live limit blocked is reported as blocked', async () => {
    recordParticipantConsent.mockResolvedValue({ promoted: false, blockedByLiveLimit: true });
    const out = await create(baseBody(consent), { consent: { kind: 'participant', channel: 'voice' } as never });
    expect(out).toMatchObject({ ok: true, created: { blockedByLiveLimit: true } });
  });

  it('a failed participant consent write rolls the item back', async () => {
    const cause = new Error('ledger down');
    recordParticipantConsent.mockRejectedValue(cause);
    const out = await create(baseBody(consent), { consent: { kind: 'participant', channel: 'voice' } as never });
    expect(out.ok === false && out.reason === 'error' && out.err).toBeInstanceOf(ConsentWriteError);
    expect(out).toMatchObject({ err: { message: 'consent write failed', cause } });
  });
});

describe('mapCreateItemError', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const map = (err: unknown) => mapCreateItemError(err, log as any);

  it('500 CONSENT_WRITE_FAILED for a consent write failure', () => {
    expect(map(new ConsentWriteError('x'))).toMatchObject({ status: 500, body: { error: 'CONSENT_WRITE_FAILED' } });
  });

  it('propagates an ItemServiceError status, code and details, details never overriding the code', () => {
    const err = new FakeItemServiceError(409, 'PROFILE_LIMIT_REACHED', 'full', { limit_type: 'live', error: 'X' });
    expect(map(err)).toEqual({ status: 409, body: { limit_type: 'live', error: 'PROFILE_LIMIT_REACHED', message: 'full' } });
  });

  it('409 ITEM_ALREADY_EXISTS for PG 23505', () => {
    expect(map(new FakeDrizzleQueryError(new FakeDatabaseError('23505'))).body.error).toBe('ITEM_ALREADY_EXISTS');
  });

  it('400 INVALID_REFERENCE for PG 23503', () => {
    expect(map(new FakeDrizzleQueryError(new FakeDatabaseError('23503')))).toMatchObject({ status: 400 });
  });

  it.each([
    ['an unmapped PG code', new FakeDrizzleQueryError(new FakeDatabaseError('40001'))],
    ['a query error whose cause is not a DatabaseError', new FakeDrizzleQueryError(new Error('x'))],
    ['anything else', new Error('boom')],
  ])('500 INTERNAL_SERVER_ERROR for %s (logged)', (_n, err) => {
    expect(map(err)).toMatchObject({ status: 500, body: { error: 'INTERNAL_SERVER_ERROR' } });
    expect(log.error).toHaveBeenCalledWith({ err }, 'Failed to create item');
  });

  it('logs the error only, whatever else it is given', () => {
    const err = new Error('boom');
    Reflect.apply(mapCreateItemError, undefined, [err, log, { item_state: { name: 'Asha' } }]);
    expect(log.error).toHaveBeenCalledExactlyOnceWith({ err }, 'Failed to create item');
  });
});

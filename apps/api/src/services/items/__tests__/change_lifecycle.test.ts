import { describe, it, expect, vi, beforeEach } from 'vitest';

// The service runs everything inside `db.transaction`; the fake tx serves
// queued rows to select and records each update. Cases come from the unit
// suite of the removed /item/lifecycle route (signals-dpg#1105).
const {
  rowQueue,
  updates,
  dbState,
  getNetworkConfigById,
  getOrFetchSchemaByUrl,
  decryptItemPrivate,
  latestProfileConsentDecision,
  accountConsentWithdrawn,
  executed,
  classify_item,
  buildRetiredItemState,
  cancelItemConnections,
  dispatchRetireCancelNotifications,
  dispatchItemLifecycleNotification,
  publishItemEvent,
  invalidateItemFetchCache,
  resolveGoLiveGates,
  liveSlotForTransition,
  wardLimitReached,
} = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  wardLimitReached: vi.fn(async (..._a: any[]) => false),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolveGoLiveGates: vi.fn(async (..._a: any[]) => ['schema_required'] as string[]),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  liveSlotForTransition: vi.fn(
    async (..._a: any[]) =>
      ({ stale: false, liveSlotFree: undefined }) as
        | { stale: true }
        | { stale: false; liveSlotFree: boolean | undefined },
  ),
  rowQueue: [] as unknown[][],
  updates: [] as { table: unknown; values: Record<string, unknown>; where: unknown }[],
  // Resettable failure flag — never monkey-patch the shared row queue, an
  // override there leaks into every later test in the file.
  dbState: { failWith: null as Error | null, updateMatched: true },
  // Params are declared on every mock because `vi.fn(() => ...)` infers a
  // ZERO-ARG signature, which breaks both the spread-through in the vi.mock
  // factory and `mock.calls[0][0]` under tsc.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getNetworkConfigById: vi.fn(async (..._a: any[]) => ({ pause_enabled: true })),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getOrFetchSchemaByUrl: vi.fn(async (..._a: any[]) => ({
    required: ['name'],
    properties: { name: {} },
  })),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  decryptItemPrivate: vi.fn((..._a: any[]) => ({ mergedState: { name: 'Ada' } })),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  latestProfileConsentDecision: vi.fn(async (..._a: any[]): Promise<string | null> => 'given'),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accountConsentWithdrawn: vi.fn(async (..._a: any[]) => false),
  executed: vi.fn(),
  classify_item: vi.fn(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (..._a: any[]): { lifecycle_status: string; failed_gates?: string[] } => ({
      lifecycle_status: 'live',
    }),
  ),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildRetiredItemState: vi.fn((..._a: any[]) => ({ scrubbed: true })),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cancelItemConnections: vi.fn(async (..._a: any[]) => [] as unknown[]),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dispatchRetireCancelNotifications: vi.fn(async (..._a: any[]) => {}),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dispatchItemLifecycleNotification: vi.fn(async (..._a: any[]) => {}),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  publishItemEvent: vi.fn(async (..._a: any[]) => {}),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invalidateItemFetchCache: vi.fn(async (..._a: any[]) => {}),
}));

function nextRows() {
  if (dbState.failWith) return Promise.reject(dbState.failWith);
  return Promise.resolve(rowQueue.shift() ?? []);
}

const fakeTx = {
  // Only the owner lock runs raw SQL here.
  execute: async (query: unknown) => {
    executed(query);
  },
  select: () => ({
    from: () => ({
      where: () => {
        // A thenable so both `await .where(...)` and `.limit()` work. BOTH
        // callbacks must be forwarded — dropping `rej` makes a rejected query
        // hang the await forever.
        const result = {
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
            nextRows().then(res, rej),
          limit: () => nextRows(),
        };
        return result;
      },
    }),
  }),
  update: (table: unknown) => ({
    set: (values: Record<string, unknown>) => ({
      where: (where: unknown) => {
        if (dbState.failWith) return Promise.reject(dbState.failWith);
        // The pause/unpause write is conditional on the current status and
        // reads back the rows it changed; `updateMatched: false` simulates a
        // concurrent retire having moved the row on.
        const matched = dbState.updateMatched;
        if (matched) updates.push({ table, values, where });
        const rows = matched ? [{ item_id: 'x' }] : [];
        return Object.assign(Promise.resolve([]), { returning: () => Promise.resolve(rows) });
      },
    }),
  }),
};

const removeVerification = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/services/verification/store', () => ({ removeVerification }));
vi.mock('@/services/verification/records', () => ({
  settingsFor: vi.fn(async () => null),
  itemSchemaProperties: vi.fn(async () => ({})),
}));
vi.mock('@/feature_configs', () => ({
  getFeatureConfig: vi.fn(async () => null),
  getVerificationSettings: vi.fn(async () => null),
}));

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    transaction: (fn: (tx: any) => Promise<unknown>) => fn(fakeTx),
  },
}));

vi.mock('@dpg/database', () => ({
  items: {
    item_id: 'items.item_id',
    item_network: 'items.item_network',
    item_domain: 'items.item_domain',
    item_type: 'items.item_type',
    item_schema_url: 'items.item_schema_url',
    item_state: 'items.item_state',
    item_private_state: 'items.item_private_state',
    lifecycle_status: 'items.lifecycle_status',
    created_by: 'items.created_by',
  },
  SYSTEM_USER_ID: 'system',
}));

vi.mock('drizzle-orm', () => ({
  and: (...conds: unknown[]) => ({ op: 'and', conds }),
  eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
  // `sql` is used as a template tag (`sql\`now()\``).
  sql: (strings: TemplateStringsArray) => ({ sql: strings.join('?') }),
}));

vi.mock('@/services/items/profile_contacts', () => ({
  syncProfileContacts: async () => ({ added: 0, removed: 0, orphansDeleted: 0, skipped: 0 }),
  removeProfileContacts: async () => ({ removed: 0, orphansDeleted: 0 }),
}));

vi.mock('@/network_configs', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getNetworkConfigById: (...a: any[]) => getNetworkConfigById(...a),
}));

vi.mock('@/network_schema_cache', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getOrFetchSchemaByUrl: (...a: any[]) => getOrFetchSchemaByUrl(...a),
}));

vi.mock('@/utils/item_decrypt', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  decryptItemPrivate: (...a: any[]) => decryptItemPrivate(...a),
}));

vi.mock('@/services/consent_acceptance', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  latestProfileConsentDecision: (...a: any[]) => latestProfileConsentDecision(...a),
}));

vi.mock('@/services/consent/account_consent_gate', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accountConsentWithdrawn: (...a: any[]) => accountConsentWithdrawn(...a),
}));

vi.mock('@/services/items/classifier', () => ({
  DEFAULT_GO_LIVE_GATES: ['schema_required'],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  classify_item: (...a: any[]) => classify_item(...a),
}));

vi.mock('@/services/item_service', () => ({
  LIVE_LIMIT_UNPAUSE_MESSAGE: 'LIVE_LIMIT_UNPAUSE',
  isBlockedOnlyByLiveLimit: (c: { failed_gates?: string[] }) =>
    c.failed_gates?.length === 1 && c.failed_gates[0] === 'live_limit',
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  liveSlotForTransition: (...a: any[]) => liveSlotForTransition(...a),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  wardLimitReached: (...a: any[]) => wardLimitReached(...a),
  WARD_LIMIT_MESSAGE: () => 'WARD_LIMIT',
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolveGoLiveGates: (...a: any[]) => resolveGoLiveGates(...a),
}));

vi.mock('@/services/items/retire_pii', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildRetiredItemState: (...a: any[]) => buildRetiredItemState(...a),
}));

vi.mock('@/services/items/retire_connections', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cancelItemConnections: (...a: any[]) => cancelItemConnections(...a),
}));

vi.mock('@/notifications/notify_retire', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dispatchRetireCancelNotifications: (...a: any[]) =>
    dispatchRetireCancelNotifications(...a),
}));

// The lifecycle seam lazy-imports this; the mock intercepts the dynamic import.
vi.mock('@/notifications/notify_item_lifecycle', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dispatchItemLifecycleNotification: (...a: any[]) => dispatchItemLifecycleNotification(...a),
}));

vi.mock('@/utils/publish_item_event', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  publishItemEvent: (...a: any[]) => publishItemEvent(...a),
}));

vi.mock('@/utils/item_fetch_cache_invalidate', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invalidateItemFetchCache: (...a: any[]) => invalidateItemFetchCache(...a),
}));

import { changeItemLifecycle, type LifecycleAction } from '../change_lifecycle';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const log = { error: vi.fn(), warn: vi.fn() } as any;

const OWNER = 'user-1';
const ITEM_ID = '11111111-1111-1111-1111-111111111111';

function existingItem(overrides: Record<string, unknown> = {}) {
  return {
    item_id: ITEM_ID,
    item_network: 'blue_dot',
    item_domain: 'student',
    item_type: 'profile_1.0',
    item_schema_url: 'https://schemas.example/profile_1.0.json',
    item_state: { name: 'Ada', email: 'ada@example.com' },
    item_private_state: 'enc:blob',
    lifecycle_status: 'live',
    created_by: OWNER,
    ...overrides,
  };
}

const change = (action: LifecycleAction, mayChange: (owner: string) => boolean = (o) => o === OWNER) =>
  changeItemLifecycle({ item_id: ITEM_ID, action, actor: `account:${OWNER}`, mayChange, log });

beforeEach(() => {
  rowQueue.length = 0;
  updates.length = 0;
  dbState.failWith = null;
  dbState.updateMatched = true;
  vi.clearAllMocks();
  resolveGoLiveGates.mockResolvedValue(['schema_required']);
  liveSlotForTransition.mockResolvedValue({ stale: false, liveSlotFree: undefined });
  wardLimitReached.mockResolvedValue(false);
  getNetworkConfigById.mockResolvedValue({ pause_enabled: true });
  getOrFetchSchemaByUrl.mockResolvedValue({ required: ['name'], properties: { name: {} } });
  decryptItemPrivate.mockReturnValue({ mergedState: { name: 'Ada' } });
  latestProfileConsentDecision.mockResolvedValue('given');
  accountConsentWithdrawn.mockResolvedValue(false);
  classify_item.mockReturnValue({ lifecycle_status: 'live' });
  buildRetiredItemState.mockReturnValue({ scrubbed: true });
  cancelItemConnections.mockResolvedValue([]);
  invalidateItemFetchCache.mockResolvedValue(undefined);
  publishItemEvent.mockResolvedValue(undefined);
  dispatchItemLifecycleNotification.mockResolvedValue(undefined);
});

describe('changeItemLifecycle — access', () => {
  it('notFound when the item row does not exist', async () => {
    expect(await change('pause')).toEqual({ notFound: true });
  });

  it('not found for a copy from another exchange, with no write', async () => {
    rowQueue.push([existingItem({ created_by: 'system' })]);
    expect(await change('retire', () => true)).toEqual({ notFound: true });
    expect(updates).toHaveLength(0);
  });

  it('forbidden when mayChange refuses the owner, with no write', async () => {
    rowQueue.push([existingItem({ created_by: 'someone-else' })]);
    expect(await change('pause')).toEqual({ forbidden: true });
    expect(updates).toHaveLength(0);
  });

  it('emails the item OWNER, not the caller who paused it (#531/#534)', async () => {
    rowQueue.push([existingItem({ created_by: 'someone-else' })]);
    const result = await change('pause', () => true);
    expect(result).toMatchObject({ lifecycle_status: 'paused' });
    await vi.waitFor(() => expect(dispatchItemLifecycleNotification).toHaveBeenCalledTimes(1));
    expect(dispatchItemLifecycleNotification.mock.calls[0]![0]).toMatchObject({ op: 'pause', ownerId: 'someone-else' });
  });

  it('sends no lifecycle email on unpause', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    await change('unpause');
    await new Promise((r) => setTimeout(r, 0));
    expect(dispatchItemLifecycleNotification).not.toHaveBeenCalled();
  });

  it('a failing lifecycle email never fails the change', async () => {
    dispatchItemLifecycleNotification.mockRejectedValueOnce(new Error('NS down'));
    rowQueue.push([existingItem()]);
    await expect(change('pause')).resolves.toMatchObject({ lifecycle_status: 'paused' });
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'item-lifecycle notify (lifecycle) failed'),
    );
  });
});

describe('changeItemLifecycle — invalid transitions', () => {
  it('ALREADY_RETIRED: retire is terminal, no transition out of retired', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'retired' })]);
    expect(await change('unpause')).toEqual({ invalidAction: 'ALREADY_RETIRED' });
    expect(updates).toHaveLength(0);
  });

  it('ALREADY_RETIRED for a second retire, with no scrub or cancel', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'retired' })]);
    expect(await change('retire')).toEqual({ invalidAction: 'ALREADY_RETIRED' });
    expect(buildRetiredItemState).not.toHaveBeenCalled();
    expect(cancelItemConnections).not.toHaveBeenCalled();
  });

  it('PAUSE_NOT_ENABLED when the network gate is off', async () => {
    getNetworkConfigById.mockResolvedValue({ pause_enabled: false });
    rowQueue.push([existingItem()]);
    expect(await change('pause')).toEqual({ invalidAction: 'PAUSE_NOT_ENABLED' });
    expect(getNetworkConfigById).toHaveBeenCalledWith('blue_dot');
    expect(updates).toHaveLength(0);
  });

  it.each(['draft', 'paused'])('PAUSE_REQUIRES_LIVE when pausing a %s item', async (status) => {
    rowQueue.push([existingItem({ lifecycle_status: status })]);
    expect(await change('pause')).toEqual({ invalidAction: 'PAUSE_REQUIRES_LIVE' });
  });

  it('UNPAUSE_REQUIRES_PAUSED when unpausing a live item', async () => {
    rowQueue.push([existingItem()]);
    expect(await change('unpause')).toEqual({ invalidAction: 'UNPAUSE_REQUIRES_PAUSED' });
    expect(updates).toHaveLength(0);
  });

  it('resume is allowed even when the pause feature gate is off', async () => {
    getNetworkConfigById.mockResolvedValue({ pause_enabled: false });
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    await expect(change('unpause')).resolves.toMatchObject({ lifecycle_status: 'live' });
    expect(getNetworkConfigById).not.toHaveBeenCalled();
  });
});

describe('changeItemLifecycle — pause / unpause', () => {
  it('pause sets paused, stamps the actor, keeps the data, sweeps and publishes an upsert', async () => {
    rowQueue.push([existingItem()]);
    const result = await change('pause');
    expect(result).toMatchObject({ item_id: ITEM_ID, previous_status: 'live', lifecycle_status: 'paused', retired: false });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.values).toMatchObject({ lifecycle_status: 'paused', updated_by: `account:${OWNER}` });
    expect(updates[0]?.values).not.toHaveProperty('item_state');
    expect(updates[0]?.values).not.toHaveProperty('item_private_state');
    expect(invalidateItemFetchCache).toHaveBeenCalledWith('blue_dot', 'student');
    expect(publishItemEvent).toHaveBeenCalledWith(
      { item_network: 'blue_dot', item_domain: 'student', item_type: 'profile_1.0', item_id: ITEM_ID, op: 'upsert' },
      log,
    );
    expect(dispatchRetireCancelNotifications).not.toHaveBeenCalled();
  });

  it('unpause recomputes draft/live from the decrypted merged state', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    await expect(change('unpause')).resolves.toMatchObject({ lifecycle_status: 'live' });
    expect(decryptItemPrivate).toHaveBeenCalledWith({
      item_state: { name: 'Ada', email: 'ada@example.com' },
      item_private_state: 'enc:blob',
    });
    expect(classify_item).toHaveBeenCalledWith({
      schema: { required: ['name'], properties: { name: {} } },
      merged_state: { name: 'Ada' },
      current_status: 'draft',
      consent_accepted: true,
      gates: ['schema_required'],
      live_slot_free: undefined,
    });
    expect(publishItemEvent).toHaveBeenCalledWith(expect.objectContaining({ op: 'upsert' }), log);
  });

  it('opts into the live limit only, when the domain sets profile_limits', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    resolveGoLiveGates.mockResolvedValue(['schema_required', 'consent_required', 'live_limit']);
    liveSlotForTransition.mockResolvedValue({ stale: false, liveSlotFree: true });
    await change('unpause');
    expect(classify_item).toHaveBeenCalledWith(
      expect.objectContaining({ gates: ['schema_required', 'live_limit'], live_slot_free: true }),
    );
  });

  it('unpause double-submit: a stale slot read is refused, not a limit', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    resolveGoLiveGates.mockResolvedValue(['schema_required', 'live_limit']);
    liveSlotForTransition.mockResolvedValue({ stale: true });
    expect(await change('unpause')).toEqual({ invalidAction: 'UNPAUSE_REQUIRES_PAUSED' });
    expect(classify_item).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it('a retire committed meanwhile is never overwritten: the conditional write matches nothing', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    dbState.updateMatched = false;
    expect(await change('unpause')).toEqual({ invalidAction: 'UNPAUSE_REQUIRES_PAUSED' });
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it('unpause with the live limit full: liveLimitReached, stays paused', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    resolveGoLiveGates.mockResolvedValue(['schema_required', 'live_limit']);
    liveSlotForTransition.mockResolvedValue({ stale: false, liveSlotFree: false });
    classify_item.mockReturnValue({ lifecycle_status: 'draft', failed_gates: ['live_limit'] });
    expect(await change('unpause')).toEqual({ liveLimitReached: true });
    expect(updates).toHaveLength(0);
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it("unpause of a minor's profile with the ward cap full: wardLimitReached (#1095)", async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused', subject_birth_year: new Date().getUTCFullYear() - 12 })]);
    wardLimitReached.mockResolvedValueOnce(true);
    expect(await change('unpause')).toEqual({ wardLimitReached: true });
    expect(wardLimitReached).toHaveBeenCalledWith(expect.anything(), OWNER);
    expect(updates).toHaveLength(0);
  });

  it("unpause of the owner's own profile does not check the ward cap", async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    await change('unpause');
    expect(wardLimitReached).not.toHaveBeenCalled();
  });

  it('unpause of an incomplete or unconsented profile lands back in draft', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    latestProfileConsentDecision.mockResolvedValue(null);
    classify_item.mockReturnValue({ lifecycle_status: 'draft' });
    await expect(change('unpause')).resolves.toMatchObject({ lifecycle_status: 'draft' });
    expect(classify_item).toHaveBeenCalledWith(expect.objectContaining({ consent_accepted: false }));
    expect(updates[0]?.values.lifecycle_status).toBe('draft');
  });

  it('unpause tolerates a null private blob', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused', item_private_state: null })]);
    await change('unpause');
    expect(decryptItemPrivate).toHaveBeenCalledWith(expect.objectContaining({ item_private_state: '' }));
  });

  it('runs onChanged inside the transaction with the change', async () => {
    rowQueue.push([existingItem()]);
    const onChanged = vi.fn(async () => undefined);
    await changeItemLifecycle({ item_id: ITEM_ID, action: 'pause', actor: 'a', mayChange: () => true, onChanged, log });
    expect(onChanged).toHaveBeenCalledWith(fakeTx, expect.objectContaining({ lifecycle_status: 'paused' }));
  });
});

describe('changeItemLifecycle — consent withdrawn (#1283)', () => {
  it('unpause is refused while the profile consent is withdrawn', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    latestProfileConsentDecision.mockResolvedValue('withdrawn');
    expect(await change('unpause')).toEqual({ consentWithdrawn: 'profile' });
    expect(latestProfileConsentDecision).toHaveBeenCalledWith(fakeTx, ITEM_ID);
    expect(updates).toHaveLength(0);
    expect(publishItemEvent).not.toHaveBeenCalled();
  });

  it("unpause is refused while the owner account's terms or privacy is withdrawn", async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused', created_by: 'guardian-1' })]);
    accountConsentWithdrawn.mockResolvedValue(true);
    expect(await change('unpause', () => true)).toEqual({ consentWithdrawn: 'account' });
    expect(accountConsentWithdrawn).toHaveBeenCalledWith('guardian-1', 'blue_dot', fakeTx);
    expect(updates).toHaveLength(0);
  });

  it('names the account first when both are withdrawn: profile consent needs it', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    accountConsentWithdrawn.mockResolvedValue(true);
    latestProfileConsentDecision.mockResolvedValue('withdrawn');
    expect(await change('unpause')).toEqual({ consentWithdrawn: 'account' });
  });

  it('unpause is allowed when no consent was ever recorded', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    latestProfileConsentDecision.mockResolvedValue(null);
    await expect(change('unpause')).resolves.toMatchObject({ lifecycle_status: 'live' });
  });

  it('takes the owner lock before it reads consent', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    await change('unpause');
    expect(executed).toHaveBeenCalled();
    expect(executed.mock.invocationCallOrder[0]).toBeLessThan(accountConsentWithdrawn.mock.invocationCallOrder[0]!);
    expect(executed.mock.invocationCallOrder[0]).toBeLessThan(latestProfileConsentDecision.mock.invocationCallOrder[0]!);
  });

  it('fetches the schema before it takes the owner lock', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    await change('unpause');
    expect(executed).toHaveBeenCalled();
    expect(getOrFetchSchemaByUrl.mock.invocationCallOrder[0]).toBeLessThan(executed.mock.invocationCallOrder[0]!);
  });

  it.each(['pause', 'retire'] as const)('%s is still allowed', async (action) => {
    rowQueue.push([existingItem()]);
    accountConsentWithdrawn.mockResolvedValue(true);
    latestProfileConsentDecision.mockResolvedValue('withdrawn');
    await expect(change(action)).resolves.toHaveProperty('lifecycle_status');
  });
});

describe('changeItemLifecycle — retire (terminal and destructive)', () => {
  it('scrubs PII from the stored state without decrypting, clears the blob and locations', async () => {
    rowQueue.push([existingItem()]);
    await expect(change('retire')).resolves.toMatchObject({ lifecycle_status: 'retired', retired: true });
    expect(buildRetiredItemState).toHaveBeenCalledWith(
      { required: ['name'], properties: { name: {} } },
      { name: 'Ada', email: 'ada@example.com' },
    );
    expect(decryptItemPrivate).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.values).toMatchObject({
      lifecycle_status: 'retired',
      item_state: { scrubbed: true },
      item_private_state: '',
      item_locations: [],
      verification_status: 'pending',
      verified_fields: [],
    });
    expect(removeVerification).toHaveBeenCalledWith(fakeTx, ITEM_ID);
  });

  it('cancels every still-open connection inside the transaction', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'paused' })]);
    await change('retire');
    expect(cancelItemConnections).toHaveBeenCalledWith(
      fakeTx,
      { item_id: ITEM_ID, item_network: 'blue_dot', item_domain: 'student', item_type: 'profile_1.0' },
      log,
      `account:${OWNER}`,
    );
  });

  it('de-indexes from search, notifies cancelled counterparties and emails the owner', async () => {
    const counterparties = [
      { actionId: 'a1', actionType: 'application', ownerUserId: 'user-2', itemId: 'item-2', domain: 'employer', network: 'blue_dot' },
    ];
    cancelItemConnections.mockResolvedValue(counterparties);
    rowQueue.push([existingItem()]);
    await change('retire');
    expect(publishItemEvent).toHaveBeenCalledWith(
      { item_network: 'blue_dot', item_domain: 'student', item_type: 'profile_1.0', item_id: ITEM_ID, op: 'delete' },
      log,
    );
    expect(dispatchRetireCancelNotifications).toHaveBeenCalledWith(counterparties, log);
    await vi.waitFor(() =>
      expect(dispatchItemLifecycleNotification).toHaveBeenCalledWith(expect.objectContaining({ op: 'retire', ownerId: OWNER }), log),
    );
  });

  it('retiring a draft is allowed and never consults the pause gate', async () => {
    rowQueue.push([existingItem({ lifecycle_status: 'draft' })]);
    await expect(change('retire')).resolves.toMatchObject({ lifecycle_status: 'retired' });
    expect(getNetworkConfigById).not.toHaveBeenCalled();
  });

  it('a cache-invalidation failure is logged but never fails the retire', async () => {
    rowQueue.push([existingItem()]);
    invalidateItemFetchCache.mockRejectedValue(new Error('redis down'));
    await expect(change('retire')).resolves.toMatchObject({ lifecycle_status: 'retired' });
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'cache invalidation after lifecycle change failed');
    expect(publishItemEvent).toHaveBeenCalled();
  });
});

describe('changeItemLifecycle — failures', () => {
  it('a transaction error reaches the caller (the route answers 500)', async () => {
    dbState.failWith = new Error('db down');
    await expect(change('pause')).rejects.toThrow('db down');
  });

  it('a failed retire PII scrub commits nothing, publishes nothing and notifies no one', async () => {
    rowQueue.push([existingItem()]);
    buildRetiredItemState.mockImplementation(() => {
      throw new Error('bad schema');
    });
    await expect(change('retire')).rejects.toThrow('bad schema');
    expect(updates).toHaveLength(0);
    expect(publishItemEvent).not.toHaveBeenCalled();
    expect(dispatchRetireCancelNotifications).not.toHaveBeenCalled();
    expect(dispatchItemLifecycleNotification).not.toHaveBeenCalled();
  });
});

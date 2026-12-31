import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { ActionViewRow } from '@/services/actions/action_view';
import type { ActionContactOutcome } from '@/services/actions/action_contact';
import type { Caller } from '@/services/authz/caller';

// Each awaited db query takes the next answer from `queue`, in call order:
// the action, then the side items an org caller is checked against, then events.
const { dbState } = vi.hoisted(() => ({
  dbState: { queue: [] as unknown[][], inserted: [] as unknown[], insertFails: false },
}));

vi.mock('@api/db/postgres/drizzle_config', () => {
  const chain = (): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            const next = dbState.queue.shift() ?? [];
            return (resolve: (v: unknown) => unknown) => resolve(next);
          }
          return () => chain();
        },
      },
    );
  return {
    db: {
      select: () => chain(),
      transaction: async (fn: (tx: unknown) => Promise<void>) =>
        fn({
          insert: () => ({
            values: async (row: unknown) => {
              if (dbState.insertFails) throw new Error('audit table down');
              dbState.inserted.push(row);
            },
          }),
        }),
    },
  };
});

const callerState = vi.hoisted(() => ({ caller: { kind: 'none' } as Caller | { kind: 'none' } }));
// The real rule decides for owners; org cases set their own answers.
vi.mock('@/services/authz/caller', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/authz/caller')>();
  return { resolveCaller: () => callerState.caller, assertCustody: vi.fn(real.assertCustody) };
});
vi.mock('@/services/authz/org_reach', () => ({ checkOrgReach: vi.fn() }));
vi.mock('@/services/authz/named_contact', () => ({ namedContactReach: vi.fn(async () => 'not_found') }));
vi.mock('@/services/actions/action_view', () => ({ buildActionView: vi.fn() }));
vi.mock('@/services/actions/action_contact', () => ({
  resolveActionContact: vi.fn(),
  normalizeDates: (item: unknown) => item,
}));
vi.mock('../../item/_item_read', () => ({ revealRefusal: vi.fn() }));
vi.mock('@/services/authz/subject_scope', () => ({ isSubjectProfile: vi.fn() }));

const { get_action } = await import('../get_action');
const { assertCustody } = await import('@/services/authz/caller');
const { buildActionView } = await import('@/services/actions/action_view');
const { resolveActionContact } = await import('@/services/actions/action_contact');
const { revealRefusal } = await import('../../item/_item_read');
const { isSubjectProfile } = await import('@/services/authz/subject_scope');

const ACTION_ID = '7b0f7f43-90c1-4c6c-9d2c-3c0d5d3a8a10';
const SOURCE_ID = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a11';
const TARGET_ID = '6c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a12';
const SEEKER_OWNER = '0a6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a13';
const PROVIDER_OWNER = '0b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a14';
const ORG = '0c6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a15';
const AT = new Date('2026-12-01T10:00:00Z');

const ACTION: ActionViewRow = {
  action_id: ACTION_ID,
  action_type: 'apply',
  action_status: 'accepted',
  update_count: 1,
  version: 1,
  partition_network: 'blue_dot',
  source_item_network: 'blue_dot',
  source_item_domain: 'seeker',
  source_item_type: 'profile_1.0',
  source_item_id: SOURCE_ID,
  source_item_instance_url: 'http://localhost',
  source_item_owner: SEEKER_OWNER,
  target_item_network: 'blue_dot',
  target_item_domain: 'provider',
  target_item_type: 'job_posting_1.0',
  target_item_id: TARGET_ID,
  target_item_instance_url: 'http://localhost',
  target_item_owner: PROVIDER_OWNER,
  performed_by_org_id: null,
  performed_by_coordinator_id: null,
  performed_by_service_user_id: null,
  requirements_snapshot: {},
  remarks: null,
  match_score: null,
  created_by: null,
  updated_by: null,
  created_at: AT,
  updated_at: AT,
};

const EVENT = {
  action_type: 'apply',
  partition_network: 'blue_dot',
  event_id: '1d6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a16',
  origin_instance_domain: 'localhost',
  action_id: ACTION_ID,
  action_status: 'pending',
  update_count: 0,
  source_item_network: 'blue_dot',
  source_item_domain: 'seeker',
  source_item_type: 'profile_1.0',
  source_item_id: SOURCE_ID,
  source_item_instance_url: 'http://localhost',
  source_item_owner: SEEKER_OWNER,
  source_item_locations: [{ lat: 12.9, lon: 77.6 }],
  target_item_network: 'blue_dot',
  target_item_domain: 'provider',
  target_item_type: 'job_posting_1.0',
  target_item_id: TARGET_ID,
  target_item_instance_url: 'http://localhost',
  target_item_owner: PROVIDER_OWNER,
  target_item_locations: [{ lat: 12.8, lon: 77.5 }],
  event_payload: {},
  remarks: null,
  created_at: AT,
};

const CONTACT_ITEM = {
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  item_id: SOURCE_ID,
  item_instance_url: 'http://localhost',
  item_schema_url: 'http://localhost/schema/profile_1.0.json',
  item_state: { name: 'Asha', phone: '+919876543210' },
  item_locations: [],
  created_by: SEEKER_OWNER,
  created_at: AT,
  updated_at: AT,
};

const view = {
  resolveRevealStatuses: vi.fn(async () => {}),
  counterpartyFor: vi.fn(async () => ({ network: 'blue_dot', domain: 'seeker', item_type: 'profile_1.0', column_fields: { city: 'Pune' } })),
  displayName: vi.fn((id: string) => (id === SOURCE_ID ? 'A***' : 'Acme Jobs')),
  ownershipRoles: vi.fn(() => ['received']),
  distanceFor: vi.fn(() => 1200),
};

const owner = (account_id: string): Caller => ({ kind: 'owner', account_id });
const org: Caller = { kind: 'org', org_id: ORG, org_type: 'aggregator', via: 'service', scope: { kind: 'org' } };

async function buildApp() {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    req.user = { id: PROVIDER_OWNER, email: 'owner@example.org', name: 'Owner' };
  });
  await app.register(get_action, { prefix: '/actions' });
  return app;
}

const get = async (query = '', headers: Record<string, string> = {}) =>
  (await buildApp()).inject({ method: 'GET', url: `/actions/${ACTION_ID}${query}`, headers });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertCustody).mockReset();
  dbState.queue = [];
  dbState.inserted = [];
  dbState.insertFails = false;
  callerState.caller = owner(PROVIDER_OWNER);
  vi.mocked(buildActionView).mockResolvedValue(view as never);
  vi.mocked(revealRefusal).mockResolvedValue(null);
});

describe('GET /actions/{action_id}', () => {
  it('refuses a service caller acting for no org', async () => {
    callerState.caller = { kind: 'none' };
    const res = await get();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'MISSING_ACTING_ORG' });
  });

  it('answers 404 for an action that does not exist', async () => {
    dbState.queue = [[]];
    const res = await get();
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'ACTION_NOT_FOUND' });
  });

  it('answers 404 to an owner of neither side', async () => {
    callerState.caller = owner('ffffffff-90c1-4c6c-9d2c-3c0d5d3a8a17');
    dbState.queue = [[ACTION]];
    const res = await get();
    expect(res.statusCode).toBe(404);
    expect(buildActionView).not.toHaveBeenCalled();
  });

  it('returns the action with names, roles and distance, and an ETag', async () => {
    dbState.queue = [[ACTION]];
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      action_id: ACTION_ID,
      source_item_name: 'A***',
      target_item_name: 'Acme Jobs',
      ownership_roles: ['received'],
      distance_m: 1200,
    });
    expect(res.json()).not.toHaveProperty('events');
    expect(res.headers.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(res.headers['cache-control']).toBe('private, no-cache');
    // An owner sees private names; the viewer acts from the target side only.
    const options = vi.mocked(buildActionView).mock.calls[0]?.[1];
    expect(options?.revealPrivateNames).toBe(true);
    expect(options?.sidesOf(ACTION)).toEqual({ source: false, target: true });
  });

  it.each([['the same tag', (e: string) => e], ['a weak tag in a list', (e: string) => `"x", W/${e}`], ['*', () => '*']])(
    'answers 304 to If-None-Match with %s',
    async (_name, header) => {
      dbState.queue = [[ACTION]];
      const first = await get();
      const etag = String(first.headers.etag);
      dbState.queue = [[ACTION]];
      const res = await get('', { 'if-none-match': header(etag) });
      expect(res.statusCode).toBe(304);
      expect(res.body).toBe('');
    },
  );

  it('answers 200 when If-None-Match names another tag', async () => {
    dbState.queue = [[ACTION]];
    const res = await get('', { 'if-none-match': '"stale"' });
    expect(res.statusCode).toBe(200);
  });

  it('adds the counterparty and the events with their locations for an owner', async () => {
    dbState.queue = [[ACTION], [EVENT]];
    const res = await get('?include=events,counterparty');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.counterparty).toEqual({ network: 'blue_dot', domain: 'seeker', item_type: 'profile_1.0', column_fields: { city: 'Pune' } });
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ event_id: EVENT.event_id, source_item_locations: EVENT.source_item_locations });
  });

  describe('an org caller', () => {
    beforeEach(() => {
      callerState.caller = org;
    });

    it('reads an action on a profile in its custody, without event locations or private names', async () => {
      // source side item, target side item, then events
      dbState.queue = [
        [{ created_by: SEEKER_OWNER, custodian_org_id: ORG, subject_birth_year: null }],
        [{ created_by: PROVIDER_OWNER, custodian_org_id: null, subject_birth_year: null }],
        [EVENT],
      ];
      dbState.queue.unshift([ACTION]);
      vi.mocked(assertCustody).mockImplementation(async (_caller, item) =>
        item.custodian_org_id === ORG ? 'ok' : 'not_found',
      );
      const res = await get('?include=events');
      expect(res.statusCode).toBe(200);
      const event = res.json().events[0];
      expect(event).not.toHaveProperty('source_item_locations');
      expect(event).not.toHaveProperty('target_item_locations');
      const options = vi.mocked(buildActionView).mock.calls[0]?.[1];
      expect(options?.revealPrivateNames).toBe(false);
      expect(options?.sidesOf(ACTION)).toEqual({ source: true, target: false });
    });

    it("never reads through a minor's profile", async () => {
      dbState.queue = [
        [ACTION],
        [{ created_by: SEEKER_OWNER, custodian_org_id: ORG, subject_birth_year: new Date().getUTCFullYear() - 15 }],
        [],
      ];
      const res = await get();
      expect(res.statusCode).toBe(404);
      expect(assertCustody).not.toHaveBeenCalled();
    });

    it('answers 503 when custody cannot be checked', async () => {
      dbState.queue = [
        [ACTION],
        [{ created_by: SEEKER_OWNER, custodian_org_id: ORG, subject_birth_year: null }],
        [{ created_by: PROVIDER_OWNER, custodian_org_id: ORG, subject_birth_year: null }],
      ];
      vi.mocked(assertCustody).mockResolvedValueOnce('unavailable').mockResolvedValueOnce('not_found');
      const res = await get();
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: 'PERMISSIONS_UNAVAILABLE' });
    });

    it('is refused a contact reveal without the PII capability', async () => {
      dbState.queue = [[ACTION], [{ created_by: SEEKER_OWNER, custodian_org_id: ORG, subject_birth_year: null }], []];
      vi.mocked(assertCustody).mockResolvedValue('ok');
      vi.mocked(revealRefusal).mockResolvedValue({ status: 403, error: 'PII_NOT_ALLOWED', message: 'no' });
      const res = await get('?reveal=contact');
      expect(res.statusCode).toBe(403);
      expect(vi.mocked(revealRefusal).mock.calls[0]?.[2]).toEqual(['contact']);
      expect(resolveActionContact).not.toHaveBeenCalled();
    });

    it("never reveals a minor's contact", async () => {
      // Held on the target side; the counterparty (source) is a minor's profile.
      dbState.queue = [
        [ACTION],
        [],
        [{ created_by: PROVIDER_OWNER, custodian_org_id: ORG, subject_birth_year: null }],
        [{ created_by: SEEKER_OWNER, custodian_org_id: null, subject_birth_year: new Date().getUTCFullYear() - 15 }],
      ];
      vi.mocked(assertCustody).mockResolvedValue('ok');
      const res = await get('?reveal=contact');
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'CONTACT_NOT_REVEALABLE' });
      expect(resolveActionContact).not.toHaveBeenCalled();
    });
  });

  describe('reveal=contact for an owner', () => {
    const reveal = async (outcome: ActionContactOutcome) => {
      dbState.queue = [[ACTION]];
      vi.mocked(resolveActionContact).mockResolvedValue(outcome);
      return get('?reveal=contact');
    };

    it.each([
      [{ kind: 'cross_instance' } as const, 501, 'CROSS_INSTANCE_REVEAL_NOT_SUPPORTED'],
      [{ kind: 'other_missing' } as const, 404, 'ITEM_NOT_FOUND'],
      [{ kind: 'interaction_unresolved' } as const, 500, 'INTERNAL_ERROR'],
      [{ kind: 'not_revealable' } as const, 403, 'CONTACT_NOT_REVEALABLE'],
    ])('refuses %o with %i', async (outcome, status, error) => {
      const res = await reveal(outcome);
      expect(res.statusCode).toBe(status);
      expect(res.json()).toMatchObject({ error });
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    it('reads the counterparty from the side the viewer does not hold', async () => {
      await reveal({ kind: 'not_revealable' });
      expect(vi.mocked(resolveActionContact).mock.calls[0]?.[1]).toBe('target');
      expect(vi.mocked(resolveActionContact).mock.calls[0]?.[2]).toBe(PROVIDER_OWNER);
    });

    it('returns the masked view of a retired counterparty', async () => {
      const res = await reveal({ kind: 'retired', item: CONTACT_ITEM as never });
      expect(res.statusCode).toBe(200);
      expect(res.json().contact).toMatchObject({ revealed: false, reveal_blocked_reason: 'retired', item: { item_id: SOURCE_ID } });
    });

    it('returns the masked view with its reason', async () => {
      const res = await reveal({ kind: 'masked', reason: 'self', item: CONTACT_ITEM as never });
      expect(res.statusCode).toBe(200);
      expect(res.json().contact).toMatchObject({ revealed: false, reveal_blocked_reason: 'self' });
    });

    it('audits, then reveals the contact', async () => {
      const audit = { viewer_user_id: PROVIDER_OWNER, revealed_item_id: SOURCE_ID };
      const res = await reveal({ kind: 'revealed', item: CONTACT_ITEM as never, audit: audit as never });
      expect(res.statusCode).toBe(200);
      expect(res.json().contact).toMatchObject({ revealed: true, item: { item_state: { phone: '+919876543210' } } });
      expect(dbState.inserted).toEqual([audit]);
    });

    it('reveals nothing when the audit cannot be written', async () => {
      dbState.insertFails = true;
      const res = await reveal({ kind: 'revealed', item: CONTACT_ITEM as never, audit: {} as never });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ error: 'REVEAL_AUDIT_FAILED' });
      expect(res.body).not.toContain('+919876543210');
    });

    it('reveals nothing for a counterparty with no owner to audit', async () => {
      const res = await reveal({ kind: 'revealed', item: CONTACT_ITEM as never, audit: null });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ error: 'REVEAL_AUDIT_FAILED' });
      expect(dbState.inserted).toEqual([]);
    });
  });

  it("shows a child session an action on a profile linked to the child, and hides one on the guardian's other profiles", async () => {
    callerState.caller = { kind: 'owner', account_id: PROVIDER_OWNER, subject_identity_id: 'ident-1' };
    dbState.queue = [[ACTION]];
    vi.mocked(isSubjectProfile).mockResolvedValueOnce(false);
    const hidden = await get();
    expect(hidden.statusCode).toBe(404);
    expect(isSubjectProfile).toHaveBeenCalledWith(TARGET_ID, 'ident-1');
    expect(buildActionView).not.toHaveBeenCalled();

    dbState.queue = [[ACTION]];
    vi.mocked(isSubjectProfile).mockResolvedValueOnce(true);
    const shown = await get();
    expect(shown.statusCode).toBe(200);
  });

  it('shows a named contact an action on the profile they are named on, and hides it from anyone else', async () => {
    const { namedContactReach } = await import('@/services/authz/named_contact');
    callerState.caller = owner('acct-named');
    dbState.queue = [[ACTION]];
    const hidden = await get();
    expect(hidden.statusCode).toBe(404);

    vi.mocked(namedContactReach).mockImplementation(async (_account, itemId) => (itemId === TARGET_ID ? 'ok' : 'not_found'));
    dbState.queue = [[ACTION]];
    const shown = await get();
    expect(shown.statusCode).toBe(200);
    vi.mocked(namedContactReach).mockImplementation(async () => 'not_found');
  });
});

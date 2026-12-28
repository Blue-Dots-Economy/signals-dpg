import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

// An in-memory OTP store keyed by scope, so the tests see how the gate binds a
// code to the session, method, route and target.
const { codes, issued, contactFor, throttled, providerName, actionRow, targetCheck, holds } = vi.hoisted(() => ({
  targetCheck: vi.fn(),
  holds: vi.fn(),
  throttled: { on: false },
  providerName: vi.fn(),
  actionRow: vi.fn(),
  codes: new Map<string, string>(),
  issued: [] as Array<{ scope: string; scenario: unknown; variables?: unknown }>,
  contactFor: vi.fn(),
}));

vi.mock('@/services/guardian_otp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/guardian_otp')>();
  return {
    ...actual,
    issueGuardianOtp: async (args: { scope: string; scenario?: unknown; variables?: unknown }) => {
      issued.push({ scope: args.scope, scenario: args.scenario, variables: args.variables });
      codes.set(args.scope, '123456');
      return { sentTo: '******7347' };
    },
    assertVerifyAttemptAllowed: async () => {
      if (throttled.on) throw new actual.GuardianOtpError('VERIFY_THROTTLED');
    },
    verifyGuardianOtp: async ({ scope, otp }: { scope: string; otp: string }) => {
      if (codes.get(scope) !== otp) return false;
      codes.delete(scope);
      return true;
    },
  };
});
const readItem = vi.hoisted(() => vi.fn());
vi.mock('@/services/items/item_list_query', () => ({ readItemById: (id: string) => readItem(id) }));
vi.mock('@/services/owner_contact', () => ({ getOwnerOtpContact: (id: string) => contactFor(id) }));
vi.mock('@/notifications/resolve_owner', () => ({
  resolveProviderServiceName: (itemId: string, network: string) => providerName(itemId, network),
}));
vi.mock('@/services/actions/action_sides', () => ({ readActionSides: (ids: string[]) => actionRow(ids) }));
vi.mock('../scoped_target', () => ({
  checkScopedTarget: (req: unknown) => targetCheck(req),
  childHoldsAction: (...a: unknown[]) => holds(...a),
}));

import { canonicalJson, scoped_write_gate } from '../scoped_write_gate';

interface FakeReply {
  statusCode: number;
  body: unknown;
  sent: boolean;
}

function makeReply(): FakeReply & FastifyReply {
  const r = {
    statusCode: 200,
    body: undefined as unknown,
    sent: false,
    code(n: number) {
      r.statusCode = n;
      return r;
    },
    type() {
      return r;
    },
    header() {
      return r;
    },
    send(b: unknown) {
      r.body = b;
      r.sent = true;
      return r;
    },
  };
  return r as unknown as FakeReply & FastifyReply;
}

const ITEM_X = '0190a000-0000-7000-8000-00000000000a';
const ITEM_Y = '0190a000-0000-7000-8000-00000000000b';
const ACTION_A = '0190a000-0000-7000-8000-0000000000a1';
const ACTION_B = '0190a000-0000-7000-8000-0000000000b2';

function request(over: {
  method?: string;
  url?: string;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  otp?: string;
  scoped?: boolean;
  sid?: string;
  body?: unknown;
  config?: Record<string, unknown>;
}): FastifyRequest {
  const fields = {
    method: over.method ?? 'POST',
    id: 'req-1',
    user: { id: 'usr_guardian' },
    cookies: { sid: over.sid ?? 'sid-1' },
    headers: over.otp === undefined ? {} : { 'x-guardian-otp': over.otp },
    params: over.params ?? {},
    query: over.query ?? {},
    body: over.body,
    routeOptions: { url: over.url ?? '/api/v1/items', config: over.config ?? {} },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    ...(over.scoped === false ? {} : { subject_scope: { identity_id: 'idn_child' } }),
  };
  return fields as unknown as FastifyRequest;
}

const codeOf = (reply: FakeReply) => (reply.body as { error?: string } | undefined)?.error;

/** Runs a request without the header, then returns the code the guardian received. */
async function challenge(req: Parameters<typeof request>[0]): Promise<string> {
  const reply = makeReply();
  await scoped_write_gate(request(req), reply);
  expect(reply.statusCode).toBe(428);
  return '123456';
}

beforeEach(() => {
  codes.clear();
  issued.length = 0;
  contactFor.mockReset();
  throttled.on = false;
  contactFor.mockResolvedValue({ contact: '+919876547347', contactType: 'phone', name: 'Ravi' });
  providerName.mockReset();
  providerName.mockResolvedValue('Acme Works');
  actionRow.mockReset();
  actionRow.mockResolvedValue([]);
  targetCheck.mockReset();
  targetCheck.mockResolvedValue(null);
  holds.mockReset();
  holds.mockResolvedValue(true);
});

describe('scoped_write_gate', () => {
  it('POST without header sends an OTP and is 428', async () => {
    const reply = makeReply();
    await scoped_write_gate(request({}), reply);

    expect(reply.statusCode).toBe(428);
    expect(codeOf(reply)).toBe('GUARDIAN_OTP_REQUIRED');
    expect(reply.body).toMatchObject({ sent_to: '******7347' });
    expect(contactFor).toHaveBeenCalledWith('usr_guardian');
    expect(issued).toEqual([{ scope: expect.stringMatching(/^sw:/), scenario: { kind: 'scoped_write' }, variables: {} }]);
  });

  it('a valid OTP approves the request once', async () => {
    const otp = await challenge({});
    const req = request({ otp });
    const reply = makeReply();

    await scoped_write_gate(req, reply);

    expect(reply.sent).toBe(false);
    expect(req.guardian_approved).toBe(true);
  });

  it('an OTP cannot be reused', async () => {
    const otp = await challenge({});
    await scoped_write_gate(request({ otp }), makeReply());

    const again = makeReply();
    await scoped_write_gate(request({ otp }), again);

    expect(again.statusCode).toBe(403);
    expect(codeOf(again)).toBe('GUARDIAN_OTP_INVALID');
  });

  it('an OTP for route A does not approve route B', async () => {
    const otp = await challenge({ method: 'PATCH', url: '/api/v1/items/:item_id', params: { item_id: ITEM_X } });
    const reply = makeReply();

    await scoped_write_gate(
      request({ method: 'POST', url: '/api/v1/items/:item_id/lifecycle', params: { item_id: ITEM_X }, otp }),
      reply,
    );

    expect(reply.statusCode).toBe(403);
    expect(codeOf(reply)).toBe('GUARDIAN_OTP_INVALID');
  });

  it('an OTP for item X does not approve item Y', async () => {
    const url = '/api/v1/items/:item_id';
    const otp = await challenge({ method: 'PATCH', url, params: { item_id: ITEM_X } });
    const reply = makeReply();

    await scoped_write_gate(request({ method: 'PATCH', url, params: { item_id: ITEM_Y }, otp }), reply);

    expect(reply.statusCode).toBe(403);
  });

  it('an OTP issued to one session does not approve another', async () => {
    const otp = await challenge({ sid: 'sid-1' });
    const reply = makeReply();

    await scoped_write_gate(request({ sid: 'sid-2', otp }), reply);

    expect(reply.statusCode).toBe(403);
  });

  it('reveal needs an OTP; a plain GET does not', async () => {
    const url = '/api/v1/items/:item_id';
    const plain = makeReply();
    await scoped_write_gate(request({ method: 'GET', url, params: { item_id: ITEM_X } }), plain);
    expect(plain.sent).toBe(false);
    expect(issued).toHaveLength(0);

    const reveal = makeReply();
    await scoped_write_gate(
      request({ method: 'GET', url, params: { item_id: ITEM_X }, query: { reveal: ['private'] } }),
      reveal,
    );
    expect(reveal.statusCode).toBe(428);
  });

  it('a reveal OTP on a list is bound to the ids it names', async () => {
    const otp = await challenge({ method: 'GET', query: { reveal: ['private'], item_id: [ITEM_X] } });
    const reply = makeReply();

    await scoped_write_gate(request({ method: 'GET', query: { reveal: ['private'], item_id: [ITEM_Y] }, otp }), reply);

    expect(reply.statusCode).toBe(403);
  });

  it('unscoped sessions are never gated', async () => {
    const req = request({ scoped: false });
    const reply = makeReply();

    await scoped_write_gate(req, reply);

    expect(reply.sent).toBe(false);
    expect(issued).toHaveLength(0);
    expect(req.guardian_approved).toBeUndefined();
  });

  it('fails closed with 503 when the guardian has no verified contact', async () => {
    contactFor.mockResolvedValue(null);
    const reply = makeReply();

    await scoped_write_gate(request({}), reply);

    expect(reply.statusCode).toBe(503);
    expect(codeOf(reply)).toBe('GUARDIAN_CONTACT_UNAVAILABLE');
    expect(issued).toHaveLength(0);
  });

  it('answers 429 once verify attempts are throttled', async () => {
    throttled.on = true;
    const reply = makeReply();

    await scoped_write_gate(request({ otp: '123456' }), reply);

    expect(reply.statusCode).toBe(429);
    expect(codeOf(reply)).toBe('OTP_VERIFY_THROTTLED');
  });

  it('an OTP for one body does not approve another, and is not used up by the attempt', async () => {
    const url = '/api/v1/items/:item_id';
    const params = { item_id: ITEM_X };
    const otp = await challenge({ method: 'PATCH', url, params, body: { item_state: { name: 'Asha' } } });

    const other = makeReply();
    await scoped_write_gate(
      request({ method: 'PATCH', url, params, body: { item_state: { name: 'Asha', phone: '+919800000009' } }, otp }),
      other,
    );
    expect(other.statusCode).toBe(403);
    expect(codeOf(other)).toBe('GUARDIAN_OTP_INVALID');

    const same = request({ method: 'PATCH', url, params, body: { item_state: { name: 'Asha' } }, otp });
    await scoped_write_gate(same, makeReply());
    expect(same.guardian_approved).toBe(true);
  });

  it('binds the body by content, not by key order', async () => {
    const url = '/api/v1/items/:item_id';
    const params = { item_id: ITEM_X };
    const otp = await challenge({ method: 'PATCH', url, params, body: { a: 1, nested: { y: 2, x: [1, { q: 1, p: 2 }] } } });

    const req = request({ method: 'PATCH', url, params, body: { nested: { x: [1, { p: 2, q: 1 }], y: 2 }, a: 1 }, otp });
    await scoped_write_gate(req, makeReply());

    expect(req.guardian_approved).toBe(true);
  });

  it("names the action and the other side's profile in the guardian's message for a new action", async () => {
    const reply = makeReply();
    await scoped_write_gate(
      request({
        url: '/api/v1/actions',
        body: {
          action_type: 'apply',
          source_item: { item_id: ITEM_X, item_network: 'blue_dot' },
          target_item: { item_id: ITEM_Y, item_network: 'blue_dot' },
        },
      }),
      reply,
    );

    expect(reply.statusCode).toBe(428);
    expect(providerName).toHaveBeenCalledWith(ITEM_Y, 'blue_dot');
    expect(issued[0]).toMatchObject({
      scenario: { kind: 'action', actionType: 'apply', stage: 'initiate' },
      variables: { parentName: 'Ravi', providerOrgName: 'Acme Works' },
    });
  });

  it('names the action and the other side for a status change on a received action', async () => {
    actionRow.mockResolvedValue([
      {
        action_id: 'act-1',
        action_type: 'connect',
        source: { item_id: ITEM_Y, network: 'blue_dot', owner: 'usr_other' },
        target: { item_id: ITEM_X, network: 'blue_dot', owner: 'usr_guardian' },
      },
    ]);
    await scoped_write_gate(
      request({ url: '/api/v1/actions/:action_id/status', params: { action_id: 'act-1' }, body: { action_status: 'accepted' } }),
      makeReply(),
    );

    expect(providerName).toHaveBeenCalledWith(ITEM_Y, 'blue_dot');
    expect(issued[0]).toMatchObject({
      scenario: { kind: 'action', actionType: 'connect', stage: 'accept' },
      variables: { providerOrgName: 'Acme Works' },
    });
  });

  it('lists every other side for a batch of actions', async () => {
    providerName.mockImplementation(async (id: string) => (id === ITEM_X ? 'Acme Works' : 'Beta Labs'));
    await scoped_write_gate(
      request({
        url: '/api/v1/actions',
        body: [
          { action_type: 'apply', source_item: { item_id: 's', item_network: 'blue_dot' }, target_item: { item_id: ITEM_X, item_network: 'blue_dot' } },
          { action_type: 'apply', source_item: { item_id: 's', item_network: 'blue_dot' }, target_item: { item_id: ITEM_Y, item_network: 'blue_dot' } },
        ],
      }),
      makeReply(),
    );

    expect(issued[0]).toMatchObject({
      scenario: { kind: 'action_bulk', actionType: 'apply', stage: 'initiate', providerOrgNames: ['Acme Works', 'Beta Labs'], jobs: true },
    });
  });

  it('keeps the code-only message when the action cannot be described', async () => {
    actionRow.mockResolvedValue([]);
    await scoped_write_gate(
      request({ url: '/api/v1/actions/:action_id/status', params: { action_id: 'gone' }, body: { action_status: 'accepted' } }),
      makeReply(),
    );

    expect(issued[0]).toMatchObject({ scenario: { kind: 'scoped_write' } });
  });

  it('an OTP for action A does not approve a status change on action B, and stays usable on A', async () => {
    const url = '/api/v1/actions/:action_id/status';
    const body = { action_status: 'accepted' };
    const otp = await challenge({ url, params: { action_id: ACTION_A }, body });

    const other = makeReply();
    await scoped_write_gate(request({ url, params: { action_id: ACTION_B }, body, otp }), other);
    expect(other.statusCode).toBe(403);
    expect(codeOf(other)).toBe('GUARDIAN_OTP_INVALID');

    const same = request({ url, params: { action_id: ACTION_A }, body, otp });
    await scoped_write_gate(same, makeReply());
    expect(same.guardian_approved).toBe(true);
  });

  it("an OTP for action A's contact does not reveal action B's", async () => {
    const url = '/api/v1/actions/:action_id';
    const query = { reveal: ['contact'] };
    const otp = await challenge({ method: 'GET', url, params: { action_id: ACTION_A }, query });

    const other = makeReply();
    await scoped_write_gate(request({ method: 'GET', url, params: { action_id: ACTION_B }, query, otp }), other);
    expect(other.statusCode).toBe(403);

    const same = request({ method: 'GET', url, params: { action_id: ACTION_A }, query, otp });
    await scoped_write_gate(same, makeReply());
    expect(same.guardian_approved).toBe(true);
  });

  it('an OTP for one reveal kind does not approve another on the same item', async () => {
    const url = '/api/v1/items/:item_id';
    const params = { item_id: ITEM_X };
    const otp = await challenge({ method: 'GET', url, params, query: { reveal: ['private_state'] } });

    const other = makeReply();
    await scoped_write_gate(request({ method: 'GET', url, params, query: { reveal: ['contact'] }, otp }), other);
    expect(other.statusCode).toBe(403);

    const same = request({ method: 'GET', url, params, query: { reveal: ['private_state'] }, otp });
    await scoped_write_gate(same, makeReply());
    expect(same.guardian_approved).toBe(true);
  });

  it('binds every path param, not a named few', async () => {
    const url = '/api/v1/things/:thing_id/parts/:part_id';
    const otp = await challenge({ url, params: { thing_id: 't1', part_id: 'p1' }, body: {} });

    const other = makeReply();
    await scoped_write_gate(request({ url, params: { thing_id: 't1', part_id: 'p2' }, body: {}, otp }), other);
    expect(other.statusCode).toBe(403);
  });

  it('answers the route\'s 404 and sends no code when the child does not hold the target', async () => {
    targetCheck.mockResolvedValue({ status: 404, error: 'ACTION_NOT_FOUND', message: 'Action does not exist on this instance' });
    const reply = makeReply();

    await scoped_write_gate(
      request({ url: '/api/v1/actions/:action_id/status', params: { action_id: ACTION_B }, body: { action_status: 'accepted' } }),
      reply,
    );

    expect(reply.statusCode).toBe(404);
    expect(codeOf(reply)).toBe('ACTION_NOT_FOUND');
    expect(issued).toEqual([]);
    expect(contactFor).not.toHaveBeenCalled();
  });

  it("runs the route's precheck before sending a code and before using one (#1061)", async () => {
    const scoped_precheck = vi.fn(async () => ({ status: 409, error: 'CONSENT_VERSION_STALE', message: 'stale', current_version: 2 }));
    const req = { url: '/api/v1/consent-records', body: { item_id: ITEM_X }, config: { scoped_precheck } };
    const first = makeReply();
    await scoped_write_gate(request(req), first);
    expect(first.statusCode).toBe(409);
    expect(first.body).toMatchObject({ code: 'consent_version_stale', current_version: 2 });
    expect(issued).toEqual([]);

    // A code issued earlier is not used up by a refused repeat.
    scoped_precheck.mockResolvedValueOnce(null as never);
    await challenge(req);
    const repeat = makeReply();
    await scoped_write_gate(request({ ...req, otp: '123456' }), repeat);
    expect(repeat.statusCode).toBe(409);
    expect(codes.size).toBe(1);

    scoped_precheck.mockResolvedValue(null as never);
    const ok = makeReply();
    const approved = request({ ...req, otp: '123456' });
    await scoped_write_gate(approved, ok);
    expect(approved.guardian_approved).toBe(true);
  });

  it('a profile sign-off sends guardian.otp.profile with the domain, as the precreate route did (#1061)', async () => {
    const { buildGuardianOtpEvent } = await import('@/services/guardian_otp');
    readItem.mockResolvedValue({ item_id: ITEM_X, created_by: 'usr_guardian', item_domain: 'seeker' });
    await scoped_write_gate(request({ url: '/api/v1/guardian-sign-offs', body: { item_id: ITEM_X } }), makeReply());
    const sent = issued.at(-1);
    expect(sent?.scenario).toEqual({ kind: 'profile' });
    expect(sent?.variables).toMatchObject({ domain: 'seeker' });
    const event = buildGuardianOtpEvent({
      contact: 'g@example.org',
      contactType: 'email',
      otp: '123456',
      scenario: sent?.scenario as never,
      variables: sent?.variables as never,
      teamName: 'Team',
    });
    expect(event.event_type).toBe('guardian.otp.profile');

    // A profile the guardian does not hold keeps the code-only message.
    readItem.mockResolvedValue({ item_id: ITEM_X, created_by: 'someone-else', item_domain: 'seeker' });
    await scoped_write_gate(request({ url: '/api/v1/guardian-sign-offs', body: { item_id: ITEM_X }, sid: 'other' }), makeReply());
    expect(issued.at(-1)?.scenario).toEqual({ kind: 'scoped_write' });
  });

  it('names the action for a PATCH status change, one or a batch', async () => {
    actionRow.mockResolvedValue([
      {
        action_id: 'act-1',
        action_type: 'connect',
        source: { item_id: ITEM_Y, network: 'blue_dot', owner: 'usr_other' },
        target: { item_id: ITEM_X, network: 'blue_dot', owner: 'usr_guardian' },
      },
    ]);
    await scoped_write_gate(
      request({ method: 'PATCH', url: '/api/v1/actions/:action_id', params: { action_id: 'act-1' }, body: { status: 'accepted' } }),
      makeReply(),
    );
    await scoped_write_gate(
      request({ method: 'PATCH', url: '/api/v1/actions', body: [{ action_id: 'act-1', status: 'accepted' }], sid: 'sid-2' }),
      makeReply(),
    );

    expect(issued).toHaveLength(2);
    for (const sent of issued) {
      expect(sent).toMatchObject({ scenario: { kind: 'action', actionType: 'connect', stage: 'accept' } });
    }
  });

  it("never names another profile's action in the guardian's message", async () => {
    actionRow.mockResolvedValue([
      {
        action_id: 'act-1',
        action_type: 'connect',
        source: { item_id: ITEM_Y, network: 'blue_dot', owner: 'usr_other' },
        target: { item_id: ITEM_X, network: 'blue_dot', owner: 'usr_guardian' },
      },
    ]);
    holds.mockResolvedValue(false);
    await scoped_write_gate(
      request({ url: '/api/v1/actions/status-changes', body: [{ action_id: 'act-1', action_status: 'accepted' }] }),
      makeReply(),
    );

    expect(providerName).not.toHaveBeenCalled();
    expect(issued[0]).toMatchObject({ scenario: { kind: 'scoped_write' } });
  });
});

describe('canonicalJson', () => {
  it('gives two different dates two different values', () => {
    const a = canonicalJson({ at: new Date('2026-01-01T00:00:00Z') });
    const b = canonicalJson({ at: new Date('2026-06-01T00:00:00Z') });
    expect(a).not.toBe(b);
    expect(a).toBe('{"at":"2026-01-01T00:00:00.000Z"}');
  });

  it('serialises a Map and a Set by their contents, not as an empty object', () => {
    expect(canonicalJson(new Map([['k', 1]]))).not.toBe(canonicalJson(new Map([['k', 2]])));
    expect(canonicalJson(new Set(['a']))).not.toBe(canonicalJson(new Set(['b'])));
  });

  it('sorts object keys at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('uses toJSON for any other object', () => {
    const a = { toJSON: () => 'one' };
    const b = { toJSON: () => 'two' };
    expect(canonicalJson({ v: a })).not.toBe(canonicalJson({ v: b }));
  });
});

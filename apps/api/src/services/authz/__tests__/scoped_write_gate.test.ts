import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

// An in-memory OTP store keyed by scope, so the tests see how the gate binds a
// code to the session, method, route and target.
const { codes, issued, contactFor, throttled } = vi.hoisted(() => ({
  throttled: { on: false },
  codes: new Map<string, string>(),
  issued: [] as Array<{ scope: string; scenario: unknown }>,
  contactFor: vi.fn(),
}));

vi.mock('@/services/guardian_otp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/guardian_otp')>();
  return {
    ...actual,
    issueGuardianOtp: async (args: { scope: string; scenario?: unknown }) => {
      issued.push({ scope: args.scope, scenario: args.scenario });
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
vi.mock('@/services/owner_contact', () => ({ getOwnerOtpContact: (id: string) => contactFor(id) }));

import { scoped_write_gate } from '../scoped_write_gate';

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

function request(over: {
  method?: string;
  url?: string;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  otp?: string;
  scoped?: boolean;
  sid?: string;
}): FastifyRequest {
  const fields = {
    method: over.method ?? 'POST',
    id: 'req-1',
    user: { id: 'usr_guardian' },
    cookies: { sid: over.sid ?? 'sid-1' },
    headers: over.otp === undefined ? {} : { 'x-guardian-otp': over.otp },
    params: over.params ?? {},
    query: over.query ?? {},
    routeOptions: { url: over.url ?? '/api/v1/items', config: {} },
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
});

describe('scoped_write_gate', () => {
  it('POST without header sends an OTP and is 428', async () => {
    const reply = makeReply();
    await scoped_write_gate(request({}), reply);

    expect(reply.statusCode).toBe(428);
    expect(codeOf(reply)).toBe('GUARDIAN_OTP_REQUIRED');
    expect(reply.body).toMatchObject({ sent_to: '******7347' });
    expect(contactFor).toHaveBeenCalledWith('usr_guardian');
    expect(issued).toEqual([{ scope: expect.stringMatching(/^sw:/), scenario: { kind: 'scoped_write' } }]);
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
});

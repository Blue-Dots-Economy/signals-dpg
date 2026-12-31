import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

const { cfg, st } = vi.hoisted(() => ({
  cfg: {
    voice_fence_mode: 'enforce' as 'off' | 'log' | 'enforce',
    voice_client_ids: ['raya-voice-bot'],
    voice_rate_limit_per_minute: 10,
    voice_numbers_alert_per_hour: 2,
    secret: 'test-auth-secret',
  },
  st: {
    count: 1,
    rlThrow: false,
    number: { ok: true, phone: '+919876543210' } as
      | { ok: true; phone: string }
      | { ok: false; refusal: { status: number; code: string; message: string } },
    contactId: 'c-1' as string | null,
    account: null as { contactId: string | null } | null,
    inSet: new Set<string>(),
    pfadd: 1,
    pfcount: 1,
    redisThrow: false,
    redisStatus: 'ready',
    rlKeys: [] as string[],
    scopeCalls: [] as unknown[][],
  },
}));

vi.mock('@/config', () => ({ authConfig: cfg }));
vi.mock('@/utils/rate_window', () => ({
  incrWithinWindowAtomic: vi.fn(async (key: string) => {
    st.rlKeys.push(key);
    if (st.rlThrow) throw new Error('redis down');
    return st.count;
  }),
}));
vi.mock('@api/db/secondary/redis', () => ({
  redis: {
    get status() {
      return st.redisStatus;
    },
    pfadd: vi.fn(async () => {
      if (st.redisThrow) throw new Error('redis down');
      return st.pfadd;
    }),
    expire: vi.fn(async () => 1),
    pfcount: vi.fn(async () => st.pfcount),
  },
}));
vi.mock('@/services/authz/voice_caller_number', () => ({
  resolveVoiceCallerNumber: vi.fn(async () => st.number),
}));
vi.mock('@/services/authz/voice_scope', () => ({
  voiceContactId: vi.fn(async () => st.contactId),
  isVoiceProfile: vi.fn(async (...args: unknown[]) => {
    st.scopeCalls.push(args);
    return st.inSet.has(String(args[0]));
  }),
}));
vi.mock('@/services/accounts/onboard_account', () => ({
  findAccountByContact: vi.fn(async () => st.account),
}));

import { redis } from '@api/db/secondary/redis';
import { incrWithinWindowAtomic } from '@/utils/rate_window';
import { voice_fence_onSend, voice_fence_preHandler } from '../voice_fence.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

const makeReply = (statusCode = 0) => {
  const reply = {
    statusCode,
    body: undefined as unknown,
    status: vi.fn(function (this: { statusCode: number }, c: number) {
      this.statusCode = c;
      return this;
    }),
    code: vi.fn(function (this: { statusCode: number }, c: number) {
      this.statusCode = c;
      return this;
    }),
    header: vi.fn(function (this: unknown) {
      return this;
    }),
    type: vi.fn(function (this: unknown) {
      return this;
    }),
    send: vi.fn(function (this: { body: unknown }, b: unknown) {
      this.body = b;
      return this;
    }),
  };
  return reply as unknown as FastifyReply & { statusCode: number; body: unknown };
};

const makeRequest = (method: string, url: string, body?: unknown, voice = true) =>
  ({
    id: 'req-1',
    method,
    body,
    query: {},
    routeOptions: { url, config: { voice_allowed: true } },
    voice_caller: voice ? { principal: 'raya-voice-bot' } : undefined,
    log: { warn: vi.fn() },
  }) as unknown as FastifyRequest & { log: { warn: ReturnType<typeof vi.fn> } };

const code = (reply: { body: unknown }) => (reply.body as { code?: string } | undefined)?.code;

beforeEach(() => {
  cfg.voice_fence_mode = 'enforce';
  st.redisStatus = 'ready';
  st.count = 1;
  st.rlThrow = false;
  st.number = { ok: true, phone: '+919876543210' };
  st.contactId = 'c-1';
  st.account = null;
  st.inSet = new Set();
  st.pfadd = 1;
  st.pfcount = 1;
  st.redisThrow = false;
  st.rlKeys = [];
  st.scopeCalls = [];
});

describe('voice_fence_preHandler', () => {
  it('ignores a caller that is not a voice bot', async () => {
    const reply = makeReply();
    await voice_fence_preHandler(makeRequest('POST', '/api/v1/action/perform', {}, false), reply);
    expect(reply.send).not.toHaveBeenCalled();
    expect(st.rlKeys).toEqual([]);
  });

  it.each(['log', 'enforce'] as const)('refuses past the limit in %s mode, not at it', async (mode) => {
    cfg.voice_fence_mode = mode;
    st.count = 10;
    const atLimit = makeReply();
    await voice_fence_preHandler(makeRequest('GET', '/api/v1/admin/participant'), atLimit);
    expect(atLimit.send).not.toHaveBeenCalled();
    st.count = 11;
    const request = makeRequest('GET', '/api/v1/admin/participant');
    const reply = makeReply();
    await voice_fence_preHandler(request, reply);
    expect(st.rlKeys).toEqual(['voice:rl:raya-voice-bot', 'voice:rl:raya-voice-bot']);
    expect(reply.statusCode).toBe(429);
    expect(reply.body).toMatchObject({ code: 'rate_limited', error: 'RATE_LIMITED' });
    expect(reply.header).toHaveBeenCalledWith('retry-after', '60');
    expect(request.log.warn).not.toHaveBeenCalledWith(expect.anything(), 'voice_fence_would_refuse');
  });

  it('fails open when the rate counter is down', async () => {
    st.rlThrow = true;
    const request = makeRequest('GET', '/api/v1/admin/participant');
    const reply = makeReply();
    await voice_fence_preHandler(request, reply);
    expect(reply.send).not.toHaveBeenCalled();
    expect(request.log.warn).toHaveBeenCalledWith(expect.anything(), 'voice_rate_limit_unavailable');
  });

  it("refuses when the caller's number is missing", async () => {
    st.number = {
      ok: false,
      refusal: { status: 403, code: 'VOICE_CALLER_NUMBER_MISSING', message: 'no number' },
    };
    const reply = makeReply();
    await voice_fence_preHandler(makeRequest('GET', '/api/v1/admin/participant'), reply);
    expect(code(reply)).toBe('voice_caller_number_missing');
  });

  it('warns when one key passes the numbers-per-hour threshold, never with the number', async () => {
    st.pfcount = 3;
    const request = makeRequest('GET', '/api/v1/admin/participant');
    await voice_fence_preHandler(request, makeReply());
    const call = request.log.warn.mock.calls.find((c) => c[1] === 'voice_many_numbers');
    expect(call?.[0]).toEqual({ principal: 'raya-voice-bot', count: 3, metric: 'voice_numbers_per_hour' });
    expect(JSON.stringify(call)).not.toContain('9876543210');
  });

  it('counts the number as an HMAC keyed with the server secret, not a plain hash', async () => {
    const { redis } = await import('@api/db/secondary/redis');
    await voice_fence_preHandler(makeRequest('GET', '/api/v1/admin/participant'), makeReply());
    const member = vi.mocked(redis.pfadd).mock.calls.at(-1)?.[1];
    expect(member).toBe(createHmac('sha256', 'test-auth-secret').update('+919876543210').digest('base64url'));
    expect(member).not.toBe(createHash('sha256').update('+919876543210').digest('base64url'));
  });

  it('does not warn again for a number already counted this hour', async () => {
    st.pfadd = 0;
    st.pfcount = 3;
    const request = makeRequest('GET', '/api/v1/admin/participant');
    await voice_fence_preHandler(request, makeReply());
    expect(request.log.warn).not.toHaveBeenCalled();
  });

  it('fails open when the numbers counter is down', async () => {
    st.redisThrow = true;
    const request = makeRequest('GET', '/api/v1/admin/participant');
    const reply = makeReply();
    await voice_fence_preHandler(request, reply);
    expect(reply.send).not.toHaveBeenCalled();
    expect(request.log.warn).toHaveBeenCalledWith(expect.anything(), 'voice_numbers_count_unavailable');
  });

  describe.each([
    ['the rate counter', 'voice_rate_limit_unavailable', () => vi.mocked(incrWithinWindowAtomic)],
    ['the numbers counter', 'voice_numbers_count_unavailable', () => vi.mocked(redis.pfadd)],
  ] as const)('when %s is slow or fails', (_name, warning, counter) => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const warnings = (request: { log: { warn: ReturnType<typeof vi.fn> } }) =>
      request.log.warn.mock.calls.filter((call) => call[1] === warning);

    it('passes after 300 ms when it never answers', async () => {
      counter().mockImplementationOnce(() => new Promise<never>(() => {}));
      const request = makeRequest('GET', '/api/v1/admin/participant');
      const reply = makeReply();
      let done = false;
      const call = voice_fence_preHandler(request, reply).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(299);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await call;
      expect(reply.send).not.toHaveBeenCalled();
      expect(warnings(request)).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('ignores a failure after the time limit', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        counter().mockImplementationOnce(
          () =>
            new Promise<never>((_resolve, reject) => {
              setTimeout(() => reject(new Error('late')), 1000);
            }),
        );
        const request = makeRequest('GET', '/api/v1/admin/participant');
        const call = voice_fence_preHandler(request, makeReply());
        await vi.advanceTimersByTimeAsync(300);
        await call;
        await vi.advanceTimersByTimeAsync(700);
        vi.useRealTimers();
        // Node reports an unhandled rejection after the microtasks drain.
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(unhandled).not.toHaveBeenCalled();
        expect(warnings(request)).toHaveLength(1);
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('logs only the name and message of the error', async () => {
      const failure = Object.assign(new Error('refused'), { command: { name: 'auth', args: ['a-password'] } });
      counter().mockRejectedValueOnce(failure);
      const request = makeRequest('GET', '/api/v1/admin/participant');
      await voice_fence_preHandler(request, makeReply());
      expect(warnings(request)).toEqual([
        [{ err: { name: 'Error', message: 'refused' }, principal: 'raya-voice-bot' }, warning],
      ]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // A client that is not ready queues what it is sent, and sends it all on reconnect.
  it.each(['connecting', 'connect', 'reconnecting', 'close', 'end'])(
    'passes and queues no count while the Redis client is %s',
    async (status) => {
      st.redisStatus = status;
      st.count = 11;
      vi.mocked(incrWithinWindowAtomic).mockClear();
      vi.mocked(redis.pfadd).mockClear();
      const request = makeRequest('GET', '/api/v1/admin/participant');
      const reply = makeReply();
      await voice_fence_preHandler(request, reply);
      expect(reply.send).not.toHaveBeenCalled();
      expect(incrWithinWindowAtomic).not.toHaveBeenCalled();
      expect(redis.pfadd).not.toHaveBeenCalled();
      expect(request.log.warn.mock.calls.map((call) => call[1])).toEqual([
        'voice_rate_limit_unavailable',
        'voice_numbers_count_unavailable',
      ]);
    },
  );

  describe('POST /admin/participant', () => {
    const url = '/api/v1/admin/participant';

    it("lets a create for the caller's own number through", async () => {
      const reply = makeReply();
      await voice_fence_preHandler(makeRequest('POST', url, { phone_number: '+919876543210' }), reply);
      expect(reply.send).not.toHaveBeenCalled();
    });

    it('lets an update of a profile in the caller set through', async () => {
      st.account = { contactId: 'c-1' };
      st.inSet.add(P1);
      const reply = makeReply();
      await voice_fence_preHandler(makeRequest('POST', url, { phone_number: '+919876543210', item_id: P1 }), reply);
      expect(reply.send).not.toHaveBeenCalled();
    });

    it('refuses an update of a profile outside the caller set', async () => {
      st.account = { contactId: 'c-1' };
      const reply = makeReply();
      await voice_fence_preHandler(makeRequest('POST', url, { phone_number: '+919876543210', item_id: P2 }), reply);
      expect(code(reply)).toBe('voice_profile_not_callers');
    });

    it("refuses a request that lands on another contact's account", async () => {
      st.account = { contactId: 'c-other' };
      const reply = makeReply();
      await voice_fence_preHandler(
        makeRequest('POST', url, { phone_number: '+919876543210', email: 'Someone@Else.org' }),
        reply,
      );
      expect(code(reply)).toBe('voice_contact_change_blocked');
    });

    it('leaves a malformed body to the route validation', async () => {
      const reply = makeReply();
      await voice_fence_preHandler(makeRequest('POST', url, 'not-json'), reply);
      expect(reply.send).not.toHaveBeenCalled();
    });
  });

  describe('GET /admin/participant', () => {
    const url = '/api/v1/admin/participant';
    const get = (query: unknown) => Object.assign(makeRequest('GET', url), { query });

    it("lets a lookup of the caller's own number through", async () => {
      st.account = { contactId: 'c-1' };
      const reply = makeReply();
      await voice_fence_preHandler(get({ phone_number: '+919876543210' }), reply);
      expect(reply.send).not.toHaveBeenCalled();
    });

    it("refuses a lookup whose email lands on another contact's account", async () => {
      st.account = { contactId: 'c-other' };
      const reply = makeReply();
      await voice_fence_preHandler(get({ phone_number: '+919876543210', email: 'someone@else.org' }), reply);
      expect(code(reply)).toBe('voice_contact_change_blocked');
    });

    it('checks a HEAD lookup like a GET', async () => {
      st.account = { contactId: 'c-other' };
      const reply = makeReply();
      const request = Object.assign(makeRequest('HEAD', url), { query: { email: 'someone@else.org' } });
      await voice_fence_preHandler(request, reply);
      expect(code(reply)).toBe('voice_contact_change_blocked');
    });
  });

  describe('POST /action/perform', () => {
    const url = '/api/v1/action/perform';
    const body = (itemId: string) => ({
      source_item: { item_id: itemId, item_network: 'n', item_domain: 'd', item_type: 'profile_1.0' },
    });

    it('lets an action from a profile in the caller set through', async () => {
      st.inSet.add(P1);
      const reply = makeReply();
      await voice_fence_preHandler(makeRequest('POST', url, body(P1)), reply);
      expect(reply.send).not.toHaveBeenCalled();
      expect(st.scopeCalls[0]).toEqual([P1, 'c-1', { item_network: 'n', item_domain: 'd' }]);
    });

    it('refuses an action from a profile outside the caller set', async () => {
      const reply = makeReply();
      await voice_fence_preHandler(makeRequest('POST', url, body(P2)), reply);
      expect(code(reply)).toBe('voice_profile_not_callers');
    });

    it('leaves a malformed body to the route validation', async () => {
      const reply = makeReply();
      await voice_fence_preHandler(makeRequest('POST', url, {}), reply);
      expect(reply.send).not.toHaveBeenCalled();
    });
  });
});

describe('voice_fence_onSend', () => {
  const url = '/api/v1/admin/participant';
  const payload = JSON.stringify({ user_id: 'u', compliance: [], items: [{ item_id: P1 }, { item_id: P2 }] });

  async function read(mode: 'log' | 'enforce', statusCode = 200, body: unknown = payload) {
    cfg.voice_fence_mode = mode;
    st.inSet.add(P1);
    const request = makeRequest('GET', url);
    await voice_fence_preHandler(request, makeReply());
    const out = await voice_fence_onSend(request, makeReply(statusCode), body);
    return { request, out };
  }

  it('drops the profiles outside the caller set in enforce mode', async () => {
    const { out } = await read('enforce');
    expect(JSON.parse(String(out))).toEqual({ user_id: 'u', compliance: [], items: [{ item_id: P1 }] });
  });

  it('only logs what it would drop in log mode', async () => {
    const { request, out } = await read('log');
    expect(out).toBe(payload);
    expect(request.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ voice_fence: 'VOICE_PROFILE_NOT_CALLERS', dropped: 1 }),
      'voice_fence_would_refuse',
    );
  });

  it('passes non-200 answers, non-JSON and other shapes through', async () => {
    expect((await read('enforce', 404)).out).toBe(payload);
    expect((await read('enforce', 200, '{nope')).out).toBe('{nope');
    expect((await read('enforce', 200, '{"a":1}')).out).toBe('{"a":1}');
    expect((await read('enforce', 200, Buffer.from('x'))).out).toEqual(Buffer.from('x'));
  });

  it('passes the payload through when nothing is dropped', async () => {
    const all = JSON.stringify({ items: [{ item_id: P1 }] });
    expect((await read('enforce', 200, all)).out).toBe(all);
  });

  it('ignores a caller that is not a voice bot, or one the preHandler never saw', async () => {
    const other = makeRequest('GET', url, undefined, false);
    expect(await voice_fence_onSend(other, makeReply(200), payload)).toBe(payload);
    const unseen = makeRequest('GET', url);
    expect(await voice_fence_onSend(unseen, makeReply(200), payload)).toBe(payload);
  });
});

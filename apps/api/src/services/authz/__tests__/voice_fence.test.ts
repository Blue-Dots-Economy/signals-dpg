import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

const { cfg, principalState } = vi.hoisted(() => ({
  cfg: { voice_fence_mode: 'enforce' as 'off' | 'log' | 'enforce', voice_client_ids: ['raya-voice-bot'] },
  principalState: { value: 'raya-voice-bot' as string | null, calls: 0 },
}));

vi.mock('@/config', () => ({ authConfig: cfg }));
vi.mock('@/utils/service_principal', () => ({
  resolveServicePrincipal: vi.fn(async () => {
    principalState.calls += 1;
    return principalState.value;
  }),
}));

import { markVoiceCaller, refuseVoice, voiceRouteGate } from '../voice_fence.js';

const makeReply = () => {
  const reply = {
    statusCode: 0,
    body: undefined as unknown,
    code: vi.fn(function (this: { statusCode: number }, c: number) {
      this.statusCode = c;
      return this;
    }),
    status: vi.fn(function (this: { statusCode: number }, c: number) {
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

const makeRequest = (config: Record<string, unknown> = {}) =>
  ({
    id: 'req-1',
    method: 'POST',
    routeOptions: { url: '/api/v1/items', config },
    log: { warn: vi.fn() },
  }) as unknown as FastifyRequest & { log: { warn: ReturnType<typeof vi.fn> } };

beforeEach(() => {
  cfg.voice_fence_mode = 'enforce';
  cfg.voice_client_ids = ['raya-voice-bot'];
  principalState.value = 'raya-voice-bot';
  principalState.calls = 0;
});

describe('markVoiceCaller', () => {
  it('marks a listed principal', async () => {
    const request = makeRequest();
    await markVoiceCaller(request);
    expect(request.voice_caller).toEqual({ principal: 'raya-voice-bot' });
  });

  it('does not mark an unlisted principal or a person', async () => {
    principalState.value = 'aggregator-dpg';
    const service = makeRequest();
    await markVoiceCaller(service);
    expect(service.voice_caller).toBeUndefined();

    principalState.value = null;
    const person = makeRequest();
    await markVoiceCaller(person);
    expect(person.voice_caller).toBeUndefined();
  });

  it('skips the lookup when the fence is off or no client is listed', async () => {
    cfg.voice_fence_mode = 'off';
    const off = makeRequest();
    await markVoiceCaller(off);
    expect(off.voice_caller).toBeUndefined();

    cfg.voice_fence_mode = 'log';
    cfg.voice_client_ids = [];
    await markVoiceCaller(makeRequest());
    expect(principalState.calls).toBe(0);
  });

  it('looks the principal up once per request', async () => {
    const request = makeRequest();
    await markVoiceCaller(request);
    await markVoiceCaller(request);
    expect(principalState.calls).toBe(1);
  });

  it('clears a voice_caller it did not set', async () => {
    principalState.value = 'aggregator-dpg';
    const request = makeRequest();
    request.voice_caller = { principal: 'forged' };
    await markVoiceCaller(request);
    expect(request.voice_caller).toBeUndefined();
  });
});

describe('voiceRouteGate', () => {
  it('refuses a voice caller on a route without voice_allowed (enforce)', async () => {
    const request = makeRequest();
    const reply = makeReply();
    await voiceRouteGate(request, reply);
    expect(reply.statusCode).toBe(403);
    expect(reply.body).toMatchObject({ code: 'voice_route_not_allowed', status: 403 });
  });

  it('lets a voice caller through on a voice_allowed route', async () => {
    const reply = makeReply();
    expect(await voiceRouteGate(makeRequest({ voice_allowed: true }), reply)).toBeUndefined();
    expect(reply.send).not.toHaveBeenCalled();
  });

  it('only logs the refusal in log mode', async () => {
    cfg.voice_fence_mode = 'log';
    const request = makeRequest();
    const reply = makeReply();
    expect(await voiceRouteGate(request, reply)).toBeUndefined();
    expect(reply.send).not.toHaveBeenCalled();
    expect(request.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ voice_fence: 'VOICE_ROUTE_NOT_ALLOWED', principal: 'raya-voice-bot' }),
      'voice_fence_would_refuse',
    );
  });

  it('leaves other callers alone', async () => {
    principalState.value = 'aggregator-dpg';
    const reply = makeReply();
    expect(await voiceRouteGate(makeRequest(), reply)).toBeUndefined();
    expect(reply.send).not.toHaveBeenCalled();
  });

  it('gates a request once when auth runs twice', async () => {
    cfg.voice_fence_mode = 'log';
    const request = makeRequest();
    await voiceRouteGate(request, makeReply());
    await voiceRouteGate(request, makeReply());
    expect(request.log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('refuseVoice', () => {
  it('answers the given status and code in enforce mode', () => {
    const reply = makeReply();
    refuseVoice(makeRequest(), reply, { status: 429, code: 'RATE_LIMITED', message: 'slow down' });
    expect(reply.statusCode).toBe(429);
  });
});

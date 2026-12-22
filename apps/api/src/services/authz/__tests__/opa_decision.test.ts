import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';

vi.mock('@/config', () => ({
  opaConfig: { url: 'http://opa.test:8181', timeout_ms: 50 },
  authConfig: { service_narrowed_client_ids: ['qr-form'] },
}));

import { checkCapability, requireCapability } from '../opa_decision';

const log = {
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
} as unknown as FastifyBaseLogger;

const INPUT = { roles: ['coordinator'], capability: 'profiles.view' as const };

function respond(status: number, body: unknown) {
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('checkCapability', () => {
  it('returns the decision OPA gives', async () => {
    respond(200, { result: { allow: true, reasons: [], mode: 'enforce' } });
    expect(await checkCapability(INPUT, log)).toEqual({
      kind: 'decision',
      allow: true,
      reasons: [],
      mode: 'enforce',
    });
  });

  it('posts the roles and capability to the signals.decision rule', async () => {
    const fetchMock = respond(200, { result: { allow: true, reasons: [], mode: 'enforce' } });
    await checkCapability(INPUT, log);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://opa.test:8181/v1/data/signals/decision');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{"input":{"roles":["coordinator"],"capability":"profiles.view"}}');
  });

  it('reads a missing result (no bundle loaded) as unavailable', async () => {
    respond(200, {});
    expect((await checkCapability(INPUT, log)).kind).toBe('unavailable');
  });

  it('reads a malformed result as unavailable', async () => {
    respond(200, { result: { allow: 'yes' } });
    expect((await checkCapability(INPUT, log)).kind).toBe('unavailable');
  });

  it('reads a non-2xx answer as unavailable', async () => {
    respond(500, { code: 'internal_error' });
    expect((await checkCapability(INPUT, log)).kind).toBe('unavailable');
  });

  it('never follows a redirect from the OPA address', async () => {
    const fetchMock = respond(200, { result: { allow: true, reasons: [], mode: 'enforce' } });
    await checkCapability(INPUT, log);
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('error');
  });

  it('reads a redirect reply as unavailable', async () => {
    respond(307, {});
    expect((await checkCapability(INPUT, log)).kind).toBe('unavailable');
  });

  it('reads a network error as unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    expect((await checkCapability(INPUT, log)).kind).toBe('unavailable');
  });

  it('gives up after OPA_TIMEOUT_MS', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            signal = init.signal ?? undefined;
            signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      ),
    );
    const result = await checkCapability(INPUT, log);
    expect(result).toEqual({ kind: 'unavailable', reason: 'timeout' });
    expect(signal?.aborted).toBe(true);
  });
});

describe('requireCapability', () => {
  const FORWARDED = { sub: 'kc-1', user_id: 'usr_c1', azp: 'aggregator-portal', roles: ['coordinator'] };

  function requestWith(fields: Record<string, unknown>) {
    const requestLog = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
    // A partial request: requireCapability reads only the auth fields and the logger.
    const request = { log: requestLog, ...fields } as unknown as FastifyRequest;
    return { request, requestLog };
  }

  const forwarded = () =>
    requestWith({
      user: { id: 'usr_svc', email: 'svc@example.org', name: 'Service' },
      service_client_id: 'aggregator-dpg',
      forwarded_user: FORWARDED,
    });

  it("asks OPA with the forwarded coordinator's roles and allows", async () => {
    const fetchMock = respond(200, { result: { allow: true, reasons: [], mode: 'enforce' } });
    const { request } = forwarded();
    expect(await requireCapability(request, 'profiles.view_pii')).toBe('ok');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      '{"input":{"roles":["coordinator"],"capability":"profiles.view_pii"}}',
    );
  });

  it('refuses on an enforced deny', async () => {
    respond(200, { result: { allow: false, reasons: ['no'], mode: 'enforce' } });
    expect(await requireCapability(forwarded().request, 'profiles.view_pii')).toBe('refused');
  });

  it('allows on a log-mode deny and logs it without personal data', async () => {
    respond(200, { result: { allow: false, reasons: ['no role grants it'], mode: 'log' } });
    const { request, requestLog } = forwarded();
    expect(await requireCapability(request, 'profiles.view_pii')).toBe('ok');
    expect(requestLog.warn).toHaveBeenCalledWith(
      {
        capability: 'profiles.view_pii',
        roles_count: 1,
        reasons: ['no role grants it'],
        forwarded_sub: 'kc-1',
      },
      'capability_check_would_refuse',
    );
  });

  it('reports unavailable when OPA cannot answer', async () => {
    respond(500, {});
    expect(await requireCapability(forwarded().request, 'profiles.view_pii')).toBe('unavailable');
  });

  it.each([
    ['a service token', { user: { id: 'usr_svc' }, service_client_id: 'aggregator-dpg' }],
    ['an api key', { user: { id: 'usr_svc' }, api_key_user_id: 'usr_svc' }],
  ])('lets %s through without asking OPA', async (_label, fields) => {
    const fetchMock = respond(200, { result: { allow: false, reasons: [], mode: 'enforce' } });
    expect(await requireCapability(requestWith(fields).request, 'profiles.view_pii')).toBe('ok');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a cookie session owner', { user: { id: 'usr_1' } }],
    ['a narrowed service token', { user: { id: 'usr_svc' }, service_client_id: 'qr-form' }],
    ['no credential', {}],
  ])('refuses %s without asking OPA', async (_label, fields) => {
    const fetchMock = respond(200, { result: { allow: true, reasons: [], mode: 'enforce' } });
    expect(await requireCapability(requestWith(fields).request, 'profiles.view_pii')).toBe('refused');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

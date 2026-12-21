import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('@/config', () => ({
  opaConfig: { url: 'http://opa.test:8181', timeout_ms: 50 },
}));

import { checkCapability } from '../opa_decision';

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

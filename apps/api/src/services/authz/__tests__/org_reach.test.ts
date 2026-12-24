import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const opaConfig = vi.hoisted(() => ({ url: 'http://opa.test:8181', timeout_ms: 50 }));
vi.mock('@/config', () => ({ opaConfig }));

import { checkOrgReach } from '../org_reach';

const log = {
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
} as unknown as FastifyBaseLogger;

const CALLER = '11111111-1111-4111-8111-111111111111';
const CUSTODIAN = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const INPUT = { callerOrgId: CALLER, custodianOrgId: CUSTODIAN };
// Signals stores aggregator orgs as `org_<uuid>` (POST /admin/aggregator/upsert).
const SIGNALS_CALLER = `org_${CALLER}`;
const SIGNALS_CUSTODIAN = `org_${CUSTODIAN}`;
const TREE_URL = `http://opa.test:8181/v1/data/org_tree/${CUSTODIAN}`;

function node(ancestors: string[]) {
  return { result: { parent: ancestors[0] ?? null, type: 'aggregator', ancestors } };
}

function respond(status: number, body: unknown) {
  const fetchMock = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  opaConfig.url = 'http://opa.test:8181';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('checkOrgReach', () => {
  it('gives the custodian itself reach without asking OPA', async () => {
    const fetchMock = respond(500, {});
    expect(await checkOrgReach({ callerOrgId: CUSTODIAN, custodianOrgId: CUSTODIAN }, log)).toEqual({
      kind: 'reach',
      via: 'custodian',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['', 'not-an-org', '../admin'])(
    'gives two identical invalid ids (%j) no reach',
    async (id) => {
      const fetchMock = respond(500, {});
      expect(await checkOrgReach({ callerOrgId: id, custodianOrgId: id }, log)).toEqual({
        kind: 'no_reach',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('gives a Signals org_<uuid> custodian itself reach without asking OPA', async () => {
    const fetchMock = respond(500, {});
    expect(
      await checkOrgReach({ callerOrgId: SIGNALS_CUSTODIAN, custodianOrgId: SIGNALS_CUSTODIAN }, log),
    ).toEqual({ kind: 'reach', via: 'custodian' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('looks a Signals org_<uuid> custodian up in the tree under that id', async () => {
    const fetchMock = respond(200, node([SIGNALS_CALLER]));
    expect(
      await checkOrgReach({ callerOrgId: SIGNALS_CALLER, custodianOrgId: SIGNALS_CUSTODIAN }, log),
    ).toEqual({ kind: 'reach', via: 'ancestor' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`http://opa.test:8181/v1/data/org_tree/${SIGNALS_CUSTODIAN}`);
  });

  it('gives an ancestor of the custodian reach', async () => {
    const fetchMock = respond(200, node([OTHER, CALLER]));
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'reach', via: 'ancestor' });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(TREE_URL);
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('error');
  });

  it('gives an org outside the ancestors no reach', async () => {
    respond(200, node([OTHER]));
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'no_reach' });
  });

  it('gives a root custodian (no ancestors) no reach to anyone else', async () => {
    respond(200, node([]));
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'no_reach' });
  });

  it.each([
    ['caller', { callerOrgId: 'not-a-uuid', custodianOrgId: CUSTODIAN }],
    ['custodian', { callerOrgId: CALLER, custodianOrgId: '../signals/decision' }],
    ['custodian with a path', { callerOrgId: CALLER, custodianOrgId: `${CUSTODIAN}/x` }],
    ['prefixed custodian with a path', { callerOrgId: CALLER, custodianOrgId: `${SIGNALS_CUSTODIAN}/x` }],
    ['prefixed custodian that is not a uuid', { callerOrgId: CALLER, custodianOrgId: 'org_../x' }],
    ['custodian with another prefix', { callerOrgId: CALLER, custodianOrgId: `key_${CUSTODIAN}` }],
  ])('refuses a %s id that is not an org id without asking OPA', async (_label, input) => {
    const fetchMock = respond(200, node([CALLER]));
    expect(await checkOrgReach(input, log)).toEqual({ kind: 'no_reach' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is unavailable when OPA_URL is empty, without a call', async () => {
    opaConfig.url = '';
    const fetchMock = respond(200, node([CALLER]));
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'not configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a custodian a loaded tree does not list as unavailable: org not in tree', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes(INPUT.custodianOrgId)
        ? new Response(JSON.stringify({}), { status: 200 })
        : new Response(JSON.stringify({ result: { parent: null, type: 'aggregator', ancestors: [] } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'org not in tree' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reads a tree that lists neither org as unavailable: tree not loaded', async () => {
    respond(200, {});
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'org tree not loaded' });
  });

  it('reads a malformed node as unavailable', async () => {
    respond(200, { result: { parent: null, type: 'aggregator', ancestors: CALLER } });
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'malformed result' });
  });

  it('reads a non-JSON body as unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>oops</html>', { status: 200 })),
    );
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'invalid json' });
  });

  it('reads a non-2xx answer as unavailable', async () => {
    respond(500, { code: 'internal_error' });
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'status 500' });
  });

  it('reads a redirect reply as unavailable', async () => {
    respond(307, {});
    expect((await checkOrgReach(INPUT, log)).kind).toBe('unavailable');
  });

  it('reads a network error as unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'unreachable' });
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
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'timeout' });
    expect(signal?.aborted).toBe(true);
  });

  it('gives up when the body stalls past OPA_TIMEOUT_MS', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init.signal?.addEventListener('abort', () =>
              controller.error(new DOMException('aborted', 'AbortError')),
            );
          },
        });
        return new Response(body, { status: 200 });
      }),
    );
    expect(await checkOrgReach(INPUT, log)).toEqual({ kind: 'unavailable', reason: 'timeout' });
  });

  it('logs ids only', async () => {
    respond(500, {});
    await checkOrgReach(INPUT, log);
    const logged = JSON.stringify(vi.mocked(log.error).mock.calls.at(-1));
    expect(logged).toContain(CUSTODIAN);
    expect(logged).not.toMatch(/name|email|phone/i);
  });
});

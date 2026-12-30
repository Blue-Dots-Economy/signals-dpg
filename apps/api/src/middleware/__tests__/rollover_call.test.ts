import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyRequest } from 'fastify';
import Fastify from 'fastify';

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    authConfig: { ...actual.authConfig, service_narrowed_client_ids: ['qr-form'] },
  };
});

const resolveServicePrincipal = vi.fn();
vi.mock('@/utils/service_principal', () => ({ resolveServicePrincipal }));

const { rolloverCall, logOldOrgId } = await import('../rollover_call.js');

const SUCCESSOR = '/api/v1/actions';
const CHANNELS: Record<string, object> = {
  owner: { user: { id: 'user_1' } },
  forwarded: { forwarded_user: { id: 'user_1' }, service_client_id: 'aggregator-dpg' },
  narrowed: { service_client_id: 'qr-form' },
  none: {},
  service: { service_client_id: 'aggregator-dpg' },
};

const info = vi.fn();
const handler = vi.fn(async () => ({ ok: true }));

/** One route behind the gate, called as `channel`. */
async function call(channel: string, when?: (request: FastifyRequest) => boolean) {
  const app = Fastify();
  app.addHook('onRequest', async (request) => {
    Object.assign(request, CHANNELS[channel]);
    request.log.info = info;
  });
  app.post('/old/:id', { preHandler: rolloverCall({ successor: SUCCESSOR, when }) }, handler);
  const res = await app.inject({ method: 'POST', url: '/old/123' });
  await app.close();
  return res;
}

beforeEach(() => {
  info.mockReset();
  handler.mockClear();
  resolveServicePrincipal.mockReset().mockResolvedValue('aggregator-dpg');
});

describe('rolloverCall', () => {
  it.each(['owner', 'forwarded', 'narrowed', 'none'])('refuses a %s caller', async (channel) => {
    const res = await call(channel);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'SERVICE_CALLER_REQUIRED' });
    expect(info).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('passes a service caller, marks the response and logs the call', async () => {
    const res = await call('service');
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toMatch(/^@\d+$/);
    expect(res.headers.sunset).toBe('Sun, 28 Mar 2027 00:00:00 GMT');
    expect(res.headers.link).toBe(`<${SUCCESSOR}>; rel="successor-version"`);
    expect(info.mock.calls).toEqual([
      [{ principal: 'aggregator-dpg', method: 'POST', route: '/old/:id' }, 'rollover_call'],
    ]);
  });

  it('still passes a service caller, with no principal, when the lookup fails', async () => {
    resolveServicePrincipal.mockRejectedValue(new Error('db down'));
    const res = await call('service');
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toMatch(/^@\d+$/);
    expect(res.headers.sunset).toBe('Sun, 28 Mar 2027 00:00:00 GMT');
    expect(res.headers.link).toBe(`<${SUCCESSOR}>; rel="successor-version"`);
    expect(info.mock.calls).toEqual([
      [{ principal: null, method: 'POST', route: '/old/:id' }, 'rollover_call'],
    ]);
  });

  it.each(['service', 'owner'])('leaves a %s call alone when `when` is false', async (channel) => {
    const res = await call(channel, () => false);
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toBeUndefined();
    expect(res.headers.sunset).toBeUndefined();
    expect(res.headers.link).toBeUndefined();
    expect(info).not.toHaveBeenCalled();
  });
});

describe('logOldOrgId', () => {
  const request = () =>
    ({
      routeOptions: { url: '/old/:id' },
      acting_org: { old_org: { id: 'org_old', coordinator_id: 'coordinator' } },
      log: { info },
    }) as unknown as FastifyRequest;

  it('logs the principal, route and old organisation id', async () => {
    logOldOrgId(request());
    await vi.waitFor(() =>
      expect(info.mock.calls).toEqual([
        [{ principal: 'aggregator-dpg', route: '/old/:id', old_org_id: 'org_old' }, 'rollover_old_org_id'],
      ]),
    );
  });

  it('still logs, with no principal, when the lookup fails', async () => {
    resolveServicePrincipal.mockRejectedValue(new Error('db down'));
    logOldOrgId(request());
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        { principal: null, route: '/old/:id', old_org_id: 'org_old' },
        'rollover_old_org_id',
      ),
    );
  });
});

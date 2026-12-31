import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

const { verifyMock, resolveMock, config } = vi.hoisted(() => ({
  verifyMock: vi.fn(),
  resolveMock: vi.fn(),
  config: { service_client_ids: ['exchange-adapter'] as string[] },
}));

vi.mock('@api/db/postgres/drizzle_config', () => ({ db: {} }));
vi.mock('@/config', () => ({ keycloakConfig: config }));
vi.mock('@/utils/keycloak_token', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/keycloak_token')>()),
  verifyKeycloakToken: verifyMock,
}));
vi.mock('@/services/auth/service_account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/auth/service_account')>()),
  resolveServiceAccount: resolveMock,
}));

import { isExchangeAdapterCaller } from '../exchange_adapter_caller.js';

const log = { warn: vi.fn(), error: vi.fn() };
const request = (headers: Record<string, string> = {}) =>
  ({ headers, log }) as unknown as FastifyRequest;
const adapterClaims = { sub: 's', aud: [], azp: 'exchange-adapter', client_id: 'exchange-adapter' };

describe('isExchangeAdapterCaller', () => {
  beforeEach(() => {
    verifyMock.mockReset();
    resolveMock.mockReset();
    config.service_client_ids = ['exchange-adapter'];
  });

  it('is false with no token, without a check', async () => {
    expect(await isExchangeAdapterCaller(request())).toBe(false);
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('never accepts an x-api-key', async () => {
    expect(await isExchangeAdapterCaller(request({ 'x-api-key': 'k' }))).toBe(false);
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('is false for an invalid token', async () => {
    verifyMock.mockResolvedValue({ ok: false, code: 'TOKEN_INVALID', message: 'bad' });
    expect(await isExchangeAdapterCaller(request({ authorization: 'Bearer t' }))).toBe(false);
  });

  it('is false for another service client', async () => {
    verifyMock.mockResolvedValue({ ok: true, claims: { ...adapterClaims, azp: 'aggregator-dpg', client_id: 'aggregator-dpg' } });
    expect(await isExchangeAdapterCaller(request({ authorization: 'Bearer t' }))).toBe(false);
  });

  it('is false when exchange-adapter is not an allowed service client', async () => {
    config.service_client_ids = [];
    verifyMock.mockResolvedValue({ ok: true, claims: adapterClaims });
    expect(await isExchangeAdapterCaller(request({ authorization: 'Bearer t' }))).toBe(false);
  });

  it('is false when no service account is provisioned', async () => {
    verifyMock.mockResolvedValue({ ok: true, claims: adapterClaims });
    resolveMock.mockResolvedValue({ ok: false, code: 'SERVICE_ACCOUNT_NOT_PROVISIONED', message: 'x' });
    expect(await isExchangeAdapterCaller(request({ authorization: 'Bearer t' }))).toBe(false);
  });

  it('is true for the Adapter token in Authorization', async () => {
    verifyMock.mockResolvedValue({ ok: true, claims: adapterClaims });
    resolveMock.mockResolvedValue({ ok: true, user: { id: 'u' }, client_id: 'exchange-adapter' });
    expect(await isExchangeAdapterCaller(request({ authorization: 'Bearer t' }))).toBe(true);
  });

  it('prefers x-exchange-service-token over the user\'s Authorization', async () => {
    verifyMock.mockResolvedValue({ ok: true, claims: adapterClaims });
    resolveMock.mockResolvedValue({ ok: true, user: { id: 'u' }, client_id: 'exchange-adapter' });
    const req = request({ authorization: 'Bearer user', 'x-exchange-service-token': 'Bearer adapter' });
    expect(await isExchangeAdapterCaller(req)).toBe(true);
    expect(verifyMock).toHaveBeenCalledWith('adapter');
  });

  it('checks once per request', async () => {
    verifyMock.mockResolvedValue({ ok: false, code: 'TOKEN_INVALID', message: 'bad' });
    const req = request({ authorization: 'Bearer t' });
    await isExchangeAdapterCaller(req);
    await isExchangeAdapterCaller(req);
    expect(verifyMock).toHaveBeenCalledTimes(1);
  });

  it('throws when Keycloak cannot be reached', async () => {
    verifyMock.mockResolvedValue({ ok: false, code: 'KEYCLOAK_UNAVAILABLE', message: 'down' });
    await expect(isExchangeAdapterCaller(request({ authorization: 'Bearer t' }))).rejects.toThrow('down');
  });
});

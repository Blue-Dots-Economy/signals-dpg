import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

const { verifyApiKeyMock, membership } = vi.hoisted(() => ({
  verifyApiKeyMock: vi.fn(),
  membership: { rows: [] as Array<{ id: string }> },
}));

vi.mock('@api/plugins/auth/verify_api_key', () => ({ verifyApiKey: verifyApiKeyMock }));
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({ limit: vi.fn(async () => membership.rows) })),
        })),
      })),
    })),
  },
}));

import { isExchangeAdapterCaller } from '../exchange_adapter_caller.js';

const request = (headers: Record<string, string> = {}) => ({ headers }) as unknown as FastifyRequest;

describe('isExchangeAdapterCaller', () => {
  beforeEach(() => {
    verifyApiKeyMock.mockReset();
    membership.rows = [];
  });

  it('is false with no x-api-key, without a lookup', async () => {
    expect(await isExchangeAdapterCaller(request())).toBe(false);
    expect(verifyApiKeyMock).not.toHaveBeenCalled();
  });

  it('is false for an invalid key: the caller is public, as before', async () => {
    verifyApiKeyMock.mockResolvedValue({ valid: false });
    expect(await isExchangeAdapterCaller(request({ 'x-api-key': 'bad' }))).toBe(false);
  });

  it('is false for a valid key of another service user', async () => {
    verifyApiKeyMock.mockResolvedValue({ valid: true, userId: 'usr_search' });
    expect(await isExchangeAdapterCaller(request({ 'x-api-key': 'k' }))).toBe(false);
  });

  it('is true for the exchange-adapter service user\'s key', async () => {
    verifyApiKeyMock.mockResolvedValue({ valid: true, userId: 'usr_adapter' });
    membership.rows = [{ id: 'org_exchange_adapter' }];
    expect(await isExchangeAdapterCaller(request({ 'x-api-key': 'k' }))).toBe(true);
  });
});

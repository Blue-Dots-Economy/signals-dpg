import { describe, it, expect, vi } from 'vitest';

type ClientResponse = { data: unknown };
type Config = { params?: Record<string, unknown>; headers?: Record<string, string> };

const consentConfig = (brand?: string) => ({
  kind: 'consent_config',
  network: 'blue_dot',
  ...(brand ? { brand } : {}),
  schema: { documents: {} },
});

// Re-imports `consent-api` against a stubbed client: the module builds its
// client once at import time.
async function loadConsentApi(schemas: unknown[]) {
  vi.resetModules();
  const post = vi.fn<(url: string, body?: unknown, config?: Config) => Promise<ClientResponse>>();
  const get = vi.fn<(url: string, config?: Config) => Promise<ClientResponse>>();
  get.mockResolvedValue({ data: schemas });
  post.mockResolvedValue({ data: {} });
  vi.doMock('@/lib/api-client', () => ({ createApiClient: () => ({ post, get }) }));
  const api = await import('@/lib/consent-api');
  return { api, post, get };
}

const terms = { network: 'blue_dot', category: 'platform_terms' as const, version: 2 };

describe('recordConsent brand', () => {
  it('drops a theme brand that has no consent override, so the network default is recorded', async () => {
    const { api, post } = await loadConsentApi([consentConfig()]);
    await api.recordConsent({ ...terms, brand: 'up-gzb' });
    expect(post.mock.calls[0]?.[1]).toEqual(terms);
  });

  it('keeps a brand that has its own consent override', async () => {
    const { api, post } = await loadConsentApi([consentConfig(), consentConfig('onetac')]);
    await api.recordConsent({ ...terms, brand: 'onetac' });
    expect(post.mock.calls[0]?.[1]).toEqual({ ...terms, brand: 'onetac' });
  });

  it('sends no brand lookup when no brand is given', async () => {
    const { api, post, get } = await loadConsentApi([consentConfig()]);
    await api.recordConsent(terms);
    expect(get).not.toHaveBeenCalled();
    expect(post.mock.calls[0]?.[1]).toEqual(terms);
  });
});

describe('guardianSignOff brand', () => {
  it('drops a theme brand that has no consent override', async () => {
    const { api, post } = await loadConsentApi([consentConfig()]);
    await api.guardianSignOff({
      network: 'blue_dot',
      item_id: '00000000-0000-4000-8000-000000000001',
      brand: 'up-gzb',
      statements: [{ category: 'profile_creation', version: 2 }],
    });
    expect(post.mock.calls[0]?.[1]).not.toHaveProperty('brand');
  });
});

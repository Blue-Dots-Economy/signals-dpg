import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();
vi.mock('../api-client', () => ({ createApiClient: () => ({ get, post, patch }) }));

const consentApi = await import('../consent-api');
const accountApi = await import('../account-api');

function httpError(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('failed', String(status), config, null, {
    status,
    statusText: '',
    headers: {},
    config,
    data,
  });
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  patch.mockReset();
});

describe('recordConsent', () => {
  it('POSTs a given consent with an Idempotency-Key', async () => {
    post.mockResolvedValue({ data: { id: 'r1' } });
    const body = { network: 'blue_dot', category: 'platform_terms' as const, version: 2 };

    await expect(consentApi.recordConsent(body)).resolves.toEqual({ id: 'r1' });

    const [url, sent, config] = post.mock.calls[0]!;
    expect(url).toBe('/api/v1/consent-records');
    expect(sent).toEqual(body);
    expect(config.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('withdrawConsent sends decision withdrawn and no version', async () => {
    post.mockResolvedValue({ data: { id: 'r2' } });
    await consentApi.withdrawConsent({ network: 'blue_dot', category: 'profile_creation', item_id: 'i1' });
    expect(post.mock.calls[0]![1]).toEqual({
      network: 'blue_dot',
      category: 'profile_creation',
      item_id: 'i1',
      decision: 'withdrawn',
    });
  });
});

describe('listConsent', () => {
  it('follows next_cursor across pages and passes the filters', async () => {
    get
      .mockResolvedValueOnce({ data: { data: [{ id: 'a' }], next_cursor: 'c1' } })
      .mockResolvedValueOnce({ data: { data: [{ id: 'b' }] } });

    const rows = await consentApi.listConsent({
      network: 'blue_dot',
      categories: ['platform_terms', 'privacy'],
      latest: true,
    });

    expect(rows).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(get).toHaveBeenNthCalledWith(1, '/api/v1/consent-records', {
      params: { network: 'blue_dot', category: 'platform_terms,privacy', latest: 'true', limit: 100 },
    });
    expect(get.mock.calls[1]![1].params.cursor).toBe('c1');
  });

  it('leaves out the category filter when none is given', async () => {
    get.mockResolvedValueOnce({ data: { data: [] } });
    await consentApi.listConsent({ network: 'blue_dot' });
    expect(get.mock.calls[0]![1].params).toEqual({ network: 'blue_dot', limit: 100 });
  });
});

describe('guardianSignOff', () => {
  it('POSTs to /guardian-sign-offs marked as a guardian sign-off', async () => {
    post.mockResolvedValue({ data: { records: [] } });
    const body = {
      item_id: 'i1',
      network: 'blue_dot',
      statements: [{ category: 'profile_creation' as const, version: 1 }],
    };
    await consentApi.guardianSignOff(body);
    const [url, sent, config] = post.mock.calls[0]!;
    expect(url).toBe('/api/v1/guardian-sign-offs');
    expect(sent).toEqual(body);
    expect(config.guardianSignOff).toBe(true);
    expect(config.headers['Idempotency-Key']).toBeTruthy();
  });
});

describe('staleConsentVersion', () => {
  it('reads current_version off a 409 CONSENT_VERSION_STALE', () => {
    const err = httpError(409, { error: 'CONSENT_VERSION_STALE', current_version: 4 });
    expect(consentApi.staleConsentVersion(err)).toBe(4);
  });

  it('answers 0 when the 409 names no version', () => {
    expect(consentApi.staleConsentVersion(httpError(409, { error: 'CONSENT_VERSION_STALE' }))).toBe(0);
  });

  it('is null for any other failure', () => {
    expect(consentApi.staleConsentVersion(httpError(422, { error: 'CONSENT_REQUIRED' }))).toBeNull();
    expect(consentApi.staleConsentVersion(new Error('boom'))).toBeNull();
  });
});

describe('account-api', () => {
  it('getAccountAge maps age_known and is_minor', async () => {
    get.mockResolvedValue({ data: { age_known: false, is_minor: false } });
    await expect(accountApi.getAccountAge('acc-1')).resolves.toEqual({ ageKnown: false, isMinor: false });
    expect(get).toHaveBeenCalledWith('/api/v1/accounts/acc-1');
  });

  it("getAccountAge reads a child's own session (no fields) as known", async () => {
    get.mockResolvedValue({ data: { account_id: 'acc-1', held_items: [] } });
    await expect(accountApi.getAccountAge('acc-1')).resolves.toEqual({ ageKnown: true, isMinor: false });
  });

  it('setAccountAge PATCHes the age with If-Match *', async () => {
    patch.mockResolvedValue({ data: {} });
    await expect(accountApi.setAccountAge('acc-1', 34)).resolves.toEqual({ isMinor: false });
    expect(patch).toHaveBeenCalledWith('/api/v1/accounts/acc-1', { age: 34 }, { headers: { 'If-Match': '*' } });
  });

  it('setAccountAge reads 422 U18_NOT_ALLOWED as a minor', async () => {
    patch.mockRejectedValue(httpError(422, { error: 'U18_NOT_ALLOWED' }));
    await expect(accountApi.setAccountAge('acc-1', 15)).resolves.toEqual({ isMinor: true });
  });

  it('setAccountAge rethrows any other failure', async () => {
    const err = httpError(412, { error: 'PRECONDITION_FAILED' });
    patch.mockRejectedValue(err);
    await expect(accountApi.setAccountAge('acc-1', 30)).rejects.toBe(err);
  });
});

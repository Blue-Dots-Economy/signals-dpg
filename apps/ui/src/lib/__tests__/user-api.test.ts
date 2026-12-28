import { describe, it, expect, vi, beforeEach } from 'vitest';

const get = vi.fn();
const patch = vi.fn();
vi.mock('../api-client', () => ({ createApiClient: () => ({ get, patch }) }));

const { getUserDomains, setUserDomains } = await import('../user-api');

describe('user-api', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads the declared domains from GET /users/{id}', async () => {
    get.mockResolvedValue({ data: { account_id: 'acc-1', domains: ['seeker'] } });
    await expect(getUserDomains('acc-1')).resolves.toEqual(['seeker']);
    expect(get).toHaveBeenCalledWith('/api/v1/users/acc-1');
  });

  it("reads no domains from a child's own session", async () => {
    get.mockResolvedValue({ data: { account_id: 'acc-1', held_items: [] } });
    await expect(getUserDomains('acc-1')).resolves.toEqual([]);
  });

  it('declares a domain with PATCH /users/{id} and If-Match *', async () => {
    patch.mockResolvedValue({ data: {} });
    await setUserDomains('acc-1', ['seeker']);
    expect(patch).toHaveBeenCalledWith('/api/v1/users/acc-1', { domains: ['seeker'] }, { headers: { 'If-Match': '*' } });
  });
});

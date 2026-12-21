import { describe, it, expect, vi } from 'vitest';

const select = vi.fn();
vi.mock('@api/db/postgres/drizzle_config', () => ({ db: { select: () => select() } }));

const { resolveServicePrincipal } = await import('../service_principal.js');

describe('resolveServicePrincipal — forwarded user token (#1054)', () => {
  it('names no service for a forwarded caller, though it runs as the paired service', async () => {
    const principal = await resolveServicePrincipal({
      service_client_id: 'aggregator-dpg',
      api_key_user_id: undefined,
      forwarded_user: { sub: 'kc-1', user_id: 'usr_c1', azp: 'aggregator-portal', roles: [] },
    });

    expect(principal).toBeNull();
    expect(select).not.toHaveBeenCalled();
  });

  it('still names the service for its own token', async () => {
    const principal = await resolveServicePrincipal({
      service_client_id: 'aggregator-dpg',
      api_key_user_id: undefined,
      forwarded_user: undefined,
    });

    expect(principal).toBe('aggregator-dpg');
  });
});

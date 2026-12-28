import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';

/**
 * The public auth-config endpoint. Beyond the self-signup/channel flags, this is
 * now what tells the UI which login screen to render — replacing a build-time
 * `VITE_AUTH_PROVIDER`, so a UI bundle can no longer disagree with the API.
 */

const mockAuthConfig = {
  allow_self_signup: false,
  login_channels: ['email', 'phone'] as Array<'email' | 'phone'>,
  provider: 'keycloak' as const,
  keycloak_enabled: true,
};

const mockKeycloakConfig = {
  base_url: '',
  realm: 'bluedots',
  ui_client_id: 'signals-ui',
};

const mockApiConfig = { minor_bulk_actions_enabled: true };
const mockSignalsSearchConfig: { exchange_network_id?: string; exchange_actions_enabled?: boolean } = {};

const { exchangeOnlyDomainsMock } = vi.hoisted(() => ({ exchangeOnlyDomainsMock: vi.fn(async () => [] as string[]) }));
vi.mock('@/utils/exchange_copies', () => ({ exchangeOnlyDomains: () => exchangeOnlyDomainsMock() }));

vi.mock('@/config', () => ({
  apiConfig: mockApiConfig,
  signalsSearchConfig: mockSignalsSearchConfig,
  authConfig: mockAuthConfig,
  keycloakConfig: mockKeycloakConfig,
}));

async function get() {
  const { auth_config } = await import('../auth_config');
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(auth_config, { prefix: '/api/v1/auth' });
  await app.ready();
  const res = await app.inject({ method: 'GET', url: '/api/v1/auth/config' });
  await app.close();
  return res;
}

beforeEach(() => {
  mockAuthConfig.allow_self_signup = false;
  mockAuthConfig.login_channels = ['email', 'phone'];
  mockAuthConfig.provider = 'keycloak';
  mockAuthConfig.keycloak_enabled = true;
  mockKeycloakConfig.base_url = '';
  mockKeycloakConfig.realm = 'bluedots';
  mockKeycloakConfig.ui_client_id = 'signals-ui';
});

describe('GET /api/v1/auth/config', () => {
  it('returns the configured self-signup + channel flags', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      selfSignupAllowed: false,
      loginChannels: ['email', 'phone'],
    });
  });

  it('publishes a single-valued authProvider — the UI has one branch to serve', async () => {
    // #517 narrowed the response schema to z.enum(['keycloak']). This is the
    // PUBLISHED CONTRACT, not just current behaviour: while the schema still
    // permitted 'betterauth', the UI's betterauth branch could not be proven
    // unreachable and so could not be deleted (#759). Widening this enum again
    // would silently resurrect that branch's reason to exist.
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json().authProvider).toBe('keycloak');
  });

  it('advertises Keycloak details once the instance is configured for it', async () => {
    mockKeycloakConfig.base_url = 'http://localhost:8080';

    const res = await get();

    expect(res.json()).toMatchObject({
      authProvider: 'keycloak',
      keycloak: { url: 'http://localhost:8080', realm: 'bluedots', clientId: 'signals-ui' },
    });
  });


  it('offers actions on other exchanges\' records only with an exchange network and the setting on', async () => {
    mockSignalsSearchConfig.exchange_actions_enabled = true;
    expect((await get()).json().exchangeActionsEnabled).toBe(false);
    mockSignalsSearchConfig.exchange_network_id = 'blue_dot';
    expect((await get()).json().exchangeActionsEnabled).toBe(true);
    mockSignalsSearchConfig.exchange_actions_enabled = false;
    expect((await get()).json().exchangeActionsEnabled).toBe(false);
    delete mockSignalsSearchConfig.exchange_network_id;
    delete mockSignalsSearchConfig.exchange_actions_enabled;
  });

  it('tells the UI whether a minor may send or accept in bulk (#917)', async () => {
    mockApiConfig.minor_bulk_actions_enabled = false;
    expect((await get()).json().minorBulkActionsEnabled).toBe(false);
    mockApiConfig.minor_bulk_actions_enabled = true;
    expect((await get()).json().minorBulkActionsEnabled).toBe(true);
  });

  it('names the network with other exchanges\' records, or null without the exchange layer', async () => {
    delete mockSignalsSearchConfig.exchange_network_id;
    expect((await get()).json().exchangeNetworkId).toBeNull();
    mockSignalsSearchConfig.exchange_network_id = 'blue_dot';
    expect((await get()).json().exchangeNetworkId).toBe('blue_dot');
    delete mockSignalsSearchConfig.exchange_network_id;
  });

  it('lists the exchange-only domains, or none', async () => {
    exchangeOnlyDomainsMock.mockResolvedValueOnce([]);
    expect((await get()).json().exchangeOnlyDomains).toEqual([]);
    exchangeOnlyDomainsMock.mockResolvedValueOnce(['provider']);
    expect((await get()).json().exchangeOnlyDomains).toEqual(['provider']);
  });

  it('withholds Keycloak details when the mode is on but no URL is configured', async () => {
    // A half-configured instance must not send the UI somewhere broken.
    mockKeycloakConfig.base_url = '';

    const res = await get();

    expect(res.json().keycloak).toBeNull();
  });

  it('never exposes the API client secret', async () => {
    mockKeycloakConfig.base_url = 'http://localhost:8080';

    const res = await get();

    // The endpoint is public and unauthenticated — only OIDC-public values.
    expect(res.body).not.toContain('secret');
  });
});

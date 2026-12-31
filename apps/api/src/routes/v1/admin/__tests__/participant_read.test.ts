import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

/**
 * Unit tests for GET /api/v1/admin/participant (read-only endpoint).
 * Mounts the route in isolation with mocked config and stubs request.acting_org.
 * Verifies the dispatch matrix and response shape without a database.
 */

vi.mock('@/config', () => ({
  apiConfig: {
    domain: 'http://source.local',
    port: 3000,
    served_domains: [{ network: 'blue_dot', domain: 'seeker' }],
    network_config_source: 'local',
    network_config_local_file: '',
    network_config_urls: [],
    allow_extra_schema_data: true,
    schema_registry_url: '',
  },
  authConfig: {
    secret: 'test-secret',
    middleware_enabled: false,
    url: 'http://source.local/api/auth',
    create_test_otp: false,
    service_narrowed_client_ids: [],
  },
  databasesConfig: {
    pg_url: 'postgres://localhost/test',
  },
  getCurrentApiBaseUrl: () => 'http://source.local',
  instance: { INSTANCE_NAME: 'test', INSTANCE_ENV: 'development' },
  api: { API_DOMAIN: 'http://source.local', API_PORT: 3000 },
  auth: {},
  databases: {},
  matchScore: {},
  notification: {},
  networkRuntime: {},
  schemaRegistry: {},
}));

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

describe('GET /api/v1/admin/participant (unit)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);

    app.addHook('preHandler', async (request, _reply) => {
      request.acting_org = {
        org_id: 'org_test',
        org_type: 'network_service' as const,
        service_user_id: 'usr_test',
      };
      request.service_client_id = 'voice-dpg';
    });

    const { participant_read } = await import('../participant_read');
    await app.register(participant_read);
  });

  it('rejects missing email and phone_number with 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/participant',
    });
    expect(res.statusCode).toBe(400);
  });

  // Accepted query shapes. 500 means the request passed Zod and reached the
  // handler (the db is a stub in this file), so these pin "the schema admits
  // this", which is what the handler-level tests cannot check — they pass
  // `query` objects straight past Zod, so a renamed param would leave every one
  // of them green while the real request silently dropped it (#692).
  it.each([
    ['email', '/participant?email=test@example.com'],
    ['phone_number', '/participant?phone_number=%2B911234567890'],
    ['network alongside email', '/participant?email=test@example.com&network=blue_dot'],
  ])('accepts %s', async (_name, url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(500);
  });

  it('rejects an empty network parameter, proving it is schema-validated (#692)', async () => {
    // `z.string().min(1)`. This is the assertion that dies on a rename: an
    // undeclared key would be stripped by Zod and fall through to the handler
    // (500) instead of being rejected here.
    const res = await app.inject({
      method: 'GET',
      url: '/participant?email=test@example.com&network=',
    });
    expect(res.statusCode).toBe(400);
  });

  it.each([
    ['an unknown value', 'live,active'],
    ['retired, which is not a filter value', 'live,retired'],
    ['an empty value', ''],
  ])('rejects lifecycle_status with %s with 400', async (_label, value) => {
    const res = await app.inject({
      method: 'GET',
      url: `/participant?email=test@example.com&lifecycle_status=${value}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it.each(['true', 'false'])('accepts include_actions=%s', async (value) => {
    const res = await app.inject({
      method: 'GET',
      url: `/participant?email=test@example.com&include_actions=${value}`,
    });
    expect(res.statusCode).toBe(500);
  });

  it('refuses include_actions=true, and not a plain lookup, for a caller that is not a service', async () => {
    const person = Fastify().withTypeProvider<ZodTypeProvider>();
    person.setValidatorCompiler(validatorCompiler);
    person.setSerializerCompiler(serializerCompiler);
    const { participant_read } = await import('../participant_read');
    await person.register(participant_read);

    const withActions = await person.inject({ method: 'GET', url: '/participant?email=test@example.com&include_actions=true' });
    expect(withActions.statusCode).toBe(403);
    expect(withActions.json().error).toBe('SERVICE_CALLER_REQUIRED');

    const plain = await person.inject({ method: 'GET', url: '/participant?email=test@example.com' });
    expect(plain.json().error).toBe('INVALID_ACTING_ORG');
  });

  it.each(['yes', '1', ''])('rejects include_actions=%s with 400', async (value) => {
    const res = await app.inject({
      method: 'GET',
      url: `/participant?email=test@example.com&include_actions=${value}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it.each(['0', '1001', 'abc'])('rejects limit=%s with 400', async (value) => {
    const res = await app.inject({
      method: 'GET',
      url: `/participant?email=test@example.com&limit=${value}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects missing acting_org with 403', async () => {
    const app2 = Fastify().withTypeProvider<ZodTypeProvider>();
    app2.setValidatorCompiler(validatorCompiler);
    app2.setSerializerCompiler(serializerCompiler);

    const { participant_read } = await import('../participant_read');
    await app2.register(participant_read);

    const res = await app2.inject({
      method: 'GET',
      url: '/participant?email=test@example.com',
    });
    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.error).toBe('INVALID_ACTING_ORG');
  });

  it('rejects an acting org outside the allowed set', async () => {
    const app2 = Fastify().withTypeProvider<ZodTypeProvider>();
    app2.setValidatorCompiler(validatorCompiler);
    app2.setSerializerCompiler(serializerCompiler);

    app2.addHook('preHandler', async (request, _reply) => {
      request.acting_org = {
        org_id: 'org_test',
        org_type: 'employer' as unknown as 'aggregator',
        service_user_id: 'usr_test',
      };
    });

    const { participant_read } = await import('../participant_read');
    await app2.register(participant_read);

    const res = await app2.inject({
      method: 'GET',
      url: '/participant?email=test@example.com',
    });
    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.error).toBe('ACTING_ORG_TYPE_NOT_ALLOWED');
  });
});

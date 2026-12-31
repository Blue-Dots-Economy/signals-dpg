import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';

// vi.mock factory — hoisted so it runs before the import below.
// Adjust the shape if necessary based on Task 4's actual DB call pattern.
const selectResults: {
  organization: Array<{ id: string; type: string; metadata?: string | null }>;
  member: Array<{ id: string }>;
  nextTable: 'organization' | 'member';
} = { organization: [], member: [], nextTable: 'organization' };

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => {
        const table = selectResults.nextTable;
        selectResults.nextTable = table === 'organization' ? 'member' : 'organization';
        return {
          where: vi.fn(() => ({
            limit: vi.fn(() => Promise.resolve(selectResults[table])),
          })),
        };
      }),
    })),
  },
}));

// `qr-form` is a narrowed service client (SERVICE_NARROWED_CLIENT_IDS).
vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    authConfig: { ...actual.authConfig, service_narrowed_client_ids: ['qr-form'] },
  };
});

const logOldOrgId = vi.hoisted(() => vi.fn());
vi.mock('../rollover_call', () => ({ logOldOrgId }));

// Import after mock so the mocked db is what acting_org_preHandler picks up.
// (This import will FAIL today — that's the point of Task 3: failing tests.)
import { acting_org_preHandler } from '../acting_org.js';

/** An aggregator-dpg organisation id: it has no `organization` row here. */
const AGGREGATOR_ORG = '0b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a01';

const makeReply = () => {
  const reply: any = {
    code: vi.fn(function (this: any) {
      return this;
    }),
    send: vi.fn(function (this: any) {
      return this;
    }),
  };
  return reply as FastifyReply;
};

const makeRequest = (
  overrides: { headers?: Record<string, string | string[]>; user?: { id: string } } = {},
): FastifyRequest =>
  ({
    headers: overrides.headers ?? {},
    user: overrides.user,
    log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
  }) as unknown as FastifyRequest;

describe('acting_org preHandler', () => {
  beforeEach(() => {
    selectResults.organization = [];
    selectResults.member = [];
    selectResults.nextTable = 'organization';
  });

  it('replies 400 MISSING_ACTING_ORG when x-acting-org-id header is missing', async () => {
    const req = makeRequest({ user: { id: 'svc_user_1' } });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(400);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'MISSING_ACTING_ORG' }),
    );
  });

  it('replies 401 UNAUTHENTICATED when request.user is not set', async () => {
    const req = makeRequest({ headers: { 'x-acting-org-id': AGGREGATOR_ORG } });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(401);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'UNAUTHENTICATED' }),
    );
  });

  it('replies 404 ACTING_ORG_NOT_FOUND when org_id does not exist', async () => {
    // selectResults.organization stays empty -> the org lookup returns [].
    const req = makeRequest({
      headers: { 'x-acting-org-id': 'org_nope' },
      user: { id: 'svc_user_1' },
    });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(404);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'ACTING_ORG_NOT_FOUND' }),
    );
  });

  it('replies 403 ACTING_ORG_TYPE_NOT_ALLOWED for an org with a non-allowed type', async () => {
    selectResults.organization = [{ id: 'org_x', type: 'consumer' }];
    const req = makeRequest({
      headers: { 'x-acting-org-id': 'org_x' },
      user: { id: 'svc_user_1' },
    });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'ACTING_ORG_TYPE_NOT_ALLOWED' }),
    );
  });

  it('replies 403 ACTING_ORG_TYPE_NOT_ALLOWED for an aggregator row left from before the move', async () => {
    selectResults.organization = [{ id: 'org_old', type: 'aggregator' }];
    selectResults.member = [{ id: 'mem_1' }];
    const req = makeRequest({ headers: { 'x-acting-org-id': 'org_old' }, user: { id: 'svc_user_1' } });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(req.acting_org).toBeUndefined();
  });

  it('replies 403 SERVICE_USER_NOT_REGISTERED when service user has no member rows', async () => {
    selectResults.member = []; // user is not a member of anything
    const req = makeRequest({
      headers: { 'x-acting-org-id': AGGREGATOR_ORG },
      user: { id: 'svc_user_1' },
    });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'SERVICE_USER_NOT_REGISTERED' }),
    );
  });

  it('happy path — attaches acting_org and does NOT call reply.code/send', async () => {
    selectResults.member = [{ id: 'mem_1' }];
    const req = makeRequest({
      headers: { 'x-acting-org-id': AGGREGATOR_ORG },
      user: { id: 'svc_user_1' },
    });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    // Successful preHandler doesn't touch reply.
    expect(reply.code).not.toHaveBeenCalled();
    expect(reply.send).not.toHaveBeenCalled();
    // It mutates request to attach the acting_org.
    expect((req as any).acting_org).toEqual({
      org_id: AGGREGATOR_ORG,
      org_type: 'aggregator',
      service_user_id: 'svc_user_1',
    });
  });

  it('happy path — accepts a network_service org_type too', async () => {
    selectResults.organization = [{ id: 'org_signals', type: 'network_service' }];
    selectResults.member = [{ id: 'mem_2' }];
    const req = makeRequest({
      headers: { 'x-acting-org-id': 'org_signals' },
      user: { id: 'svc_user_ns' },
    });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).not.toHaveBeenCalled();
    expect((req as any).acting_org).toEqual({
      org_id: 'org_signals',
      org_type: 'network_service',
      service_user_id: 'svc_user_ns',
    });
  });

  it('replies 403 for the retired `voice` org_type read from the database (#518)', async () => {
    // The one case TypeScript cannot cover. `organization.type` is plain
    // nullable text, so narrowing the union proves nothing about the rows a
    // deployed database actually holds — this middleware reads the type
    // straight from the row, so a surviving `voice` org must be refused here
    // rather than admitted with network-wide reach.
    selectResults.organization = [{ id: 'org_voice', type: 'voice' }];
    selectResults.member = [{ id: 'mem_2' }];
    const req = makeRequest({
      headers: { 'x-acting-org-id': 'org_voice' },
      user: { id: 'svc_user_voice' },
    });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'ACTING_ORG_TYPE_NOT_ALLOWED' }),
    );
    expect((req as any).acting_org).toBeUndefined();
  });

  it('treats x-acting-org-id presented as an array header (multi-value) by using the first value', async () => {
    selectResults.member = [{ id: 'mem_1' }];
    // Some HTTP setups deliver duplicated headers as string[]. The preHandler
    // should pick the first entry rather than crashing.
    const req = makeRequest({
      headers: { 'x-acting-org-id': [AGGREGATOR_ORG, 'org_other'] },
      user: { id: 'svc_user_1' },
    });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).not.toHaveBeenCalled();
    expect((req as any).acting_org?.org_id).toBe(AGGREGATOR_ORG);
  });
});

describe('acting_org preHandler: narrowed service client', () => {
  beforeEach(() => {
    selectResults.organization = [];
    selectResults.member = [{ id: 'mem_1' }];
    selectResults.nextTable = 'organization';
  });

  const narrowedRequest = (orgId: string) =>
    ({
      headers: { 'x-acting-org-id': orgId },
      user: { id: 'svc_qr' },
      service_client_id: 'qr-form',
      log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    }) as unknown as FastifyRequest;

  it('acts for an aggregator org', async () => {
    const req = narrowedRequest(AGGREGATOR_ORG);
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).not.toHaveBeenCalled();
    expect(req.acting_org?.org_type).toBe('aggregator');
  });

  it('replies 403 ACTING_ORG_TYPE_NOT_ALLOWED for a network_service org', async () => {
    selectResults.organization = [{ id: 'org_ns', type: 'network_service' }];
    const req = narrowedRequest('org_ns');
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'ACTING_ORG_TYPE_NOT_ALLOWED' }),
    );
    expect(req.acting_org).toBeUndefined();
  });

  it('still accepts a network_service org for another service client', async () => {
    selectResults.organization = [{ id: 'org_ns', type: 'network_service' }];
    const req = narrowedRequest('org_ns');
    Object.assign(req, { service_client_id: 'aggregator-dpg' });
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).not.toHaveBeenCalled();
    expect(req.acting_org?.org_type).toBe('network_service');
  });
});

describe('acting_org preHandler: an old organisation id', () => {
  const COORD = '5d0c6c0e-7f0b-4b8e-8a53-6f1f2f0f7b02';
  const NEW_IDS = JSON.stringify({ aggregator_org_id: AGGREGATOR_ORG, aggregator_coordinator_id: COORD });

  beforeEach(() => {
    selectResults.organization = [{ id: 'org_old', type: 'aggregator', metadata: NEW_IDS }];
    selectResults.member = [{ id: 'mem_1' }];
    selectResults.nextTable = 'organization';
    logOldOrgId.mockClear();
  });

  const oldIdRequest = (fields: Record<string, unknown> = { api_key_user_id: 'svc_voice' }) =>
    ({
      headers: { 'x-acting-org-id': 'org_old' },
      user: { id: 'svc_voice' },
      log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
      ...fields,
    }) as unknown as FastifyRequest;

  const expectRefused = async (req: FastifyRequest) => {
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ error: 'ACTING_ORG_TYPE_NOT_ALLOWED' }));
    expect(req.acting_org).toBeUndefined();
    expect(logOldOrgId).not.toHaveBeenCalled();
  };

  it('acts for the new organisation and the one coordinator the old id stood for', async () => {
    const req = oldIdRequest();
    const reply = makeReply();
    await acting_org_preHandler(req, reply);
    expect(reply.code).not.toHaveBeenCalled();
    expect(req.acting_org).toEqual({
      org_id: AGGREGATOR_ORG,
      org_type: 'aggregator',
      service_user_id: 'svc_voice',
      old_org: { id: 'org_old', coordinator_id: COORD },
    });
    expect(logOldOrgId).toHaveBeenCalledExactlyOnceWith(req);
  });

  it.each([null, '{}'])('refuses an old id with no new ids (metadata %s)', async (metadata) => {
    selectResults.organization = [{ id: 'org_old', type: 'aggregator', metadata }];
    await expectRefused(oldIdRequest());
  });

  it('refuses a row of another type that carries the ids', async () => {
    selectResults.organization = [{ id: 'org_old', type: 'voice', metadata: NEW_IDS }];
    await expectRefused(oldIdRequest());
  });

  it('refuses it from a narrowed service client', async () => {
    await expectRefused(oldIdRequest({ service_client_id: 'qr-form' }));
  });

  it('refuses it from a forwarded coordinator token', async () => {
    await expectRefused(
      oldIdRequest({
        service_client_id: 'aggregator-dpg',
        forwarded_user: { sub: 'kc-1', user_id: COORD, azp: 'aggregator-portal', roles: [] },
        acting_org_grant: ['org_old'],
      }),
    );
  });
});

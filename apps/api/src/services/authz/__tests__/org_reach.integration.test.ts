/**
 * Custody reach for an aggregator org as Signals actually stores it: the id
 * `POST /admin/aggregator/upsert` returns is `org_<uuid>`, and a coordinator
 * token carries that id. The custodian of a profile that coordinator created is
 * the same org, so reach must hold without OPA.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/services/authz/__tests__/org_reach.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { organization } from '@api/db/postgres/schema/auth';
import { aggregator_upsert } from '@/routes/v1/admin/aggregator/upsert';
import { opaConfig } from '@/config';
import { checkOrgReach } from '../org_reach';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const orgIds: string[] = [];
const log: FastifyBaseLogger = {
  child: () => log,
  level: 'info',
  fatal: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  silent: vi.fn(),
};

const app = Fastify().withTypeProvider<ZodTypeProvider>();

const upsertOrg = async (n: number): Promise<string> => {
  const res = await app.inject({
    method: 'POST',
    url: '/aggregator/upsert',
    payload: { external_id: `ext-${run}-${n}`, name: `reach org ${run} ${n}`, slug: `reach-${run}-${n}` },
  });
  expect(res.statusCode).toBe(200);
  const { org_id } = res.json<{ org_id: string }>();
  orgIds.push(org_id);
  return org_id;
};

describeIf('checkOrgReach with Signals org ids', () => {
  const savedOpaUrl = opaConfig.url;

  beforeAll(async () => {
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.addHook('preHandler', async (req) => {
      req.acting_org = { org_id: 'org_network_service', org_type: 'network_service', service_user_id: 'svc_test' };
    });
    await app.register(aggregator_upsert);
    await app.ready();
  });

  afterEach(() => {
    opaConfig.url = savedOpaUrl;
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    if (orgIds.length > 0) await db.delete(organization).where(inArray(organization.id, orgIds));
    await app.close();
  });

  it('gives a coordinator reach to a profile its own aggregator org holds, without OPA', async () => {
    const orgId = await upsertOrg(1);
    expect(orgId).toMatch(/^org_[0-9a-f-]{36}$/);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    opaConfig.url = 'http://opa.test:8181';

    expect(await checkOrgReach({ callerOrgId: orgId, custodianOrgId: orgId }, log)).toEqual({
      kind: 'reach',
      via: 'custodian',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks the org tree about another aggregator org under its stored id', async () => {
    const [caller, custodian] = await Promise.all([upsertOrg(2), upsertOrg(3)]);
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ result: { parent: caller, type: 'aggregator', ancestors: [caller] } }), {
          status: 200,
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    opaConfig.url = 'http://opa.test:8181';

    expect(await checkOrgReach({ callerOrgId: caller, custodianOrgId: custodian }, log)).toEqual({
      kind: 'reach',
      via: 'ancestor',
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`http://opa.test:8181/v1/data/org_tree/${custodian}`);
  });
});

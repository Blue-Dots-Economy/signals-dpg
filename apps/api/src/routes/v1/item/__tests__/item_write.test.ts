import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import type { Caller } from '@/services/authz/caller';
import type { ItemReadRow } from '@/services/items/item_list_query';

vi.mock('@/services/authz/caller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/authz/caller')>()),
  resolveCaller: vi.fn(),
}));
vi.mock('@/services/authz/org_reach', () => ({ checkOrgReach: vi.fn() }));
vi.mock('@/services/authz/named_contact', () => ({ namedContactReach: vi.fn(async () => 'not_found') }));
vi.mock('@/services/items/item_list_query', () => ({ readItemById: vi.fn() }));

const { writableItem, expectedVersionFor, parseItemIfMatch, sendWrittenItem, toResourceError } = await import('../_item_write');
const { resolveCaller } = await import('@/services/authz/caller');
const { checkOrgReach } = await import('@/services/authz/org_reach');
const { readItemById } = await import('@/services/items/item_list_query');

const ITEM = '5b6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a11';
const OWNER = '0a6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a13';
const SERVICE_ACCOUNT = '0a6f7f43-90c1-4c6c-9d2c-3c0d5d3a8a99';
const AT = new Date('2026-12-01T10:00:00Z');
const MINOR_YEAR = new Date().getUTCFullYear() - 12;

const row = (over: Partial<ItemReadRow> = {}): ItemReadRow => ({
  item_network: 'blue_dot',
  item_domain: 'seeker',
  item_type: 'profile_1.0',
  item_id: ITEM,
  item_instance_url: 'http://localhost:2742',
  item_schema_url: 'http://localhost:2742/schema/profile_1.0',
  item_state: { name: 'A***' },
  item_private_state: '',
  item_locations: [],
  created_by: OWNER,
  created_at: AT,
  updated_at: AT,
  lifecycle_status: 'draft',
  verification_status: 'pending',
  verified_fields: [],
  source_id: null,
  custodian_org_id: 'org-custodian',
  custodian_coordinator_id: null,
  updated_by: null,
  version: 4,
  subject_birth_year: null,
  created_at_key: '2026-12-01T10:00:00.000000Z',
  ...over,
});

const owner: Caller = { kind: 'owner', account_id: OWNER };
const aggregator: Caller = { kind: 'org', org_id: 'org-agg', org_type: 'aggregator', via: 'service', scope: { kind: 'org' } };
const networkService: Caller = { kind: 'org', org_id: 'org-ns', org_type: 'network_service', via: 'service', scope: { kind: 'missing' } };

type Options = { adminBypass?: boolean; networkServiceBypass?: boolean };

async function buildApp(user: { id: string; role?: string } | undefined, options: Options = {}) {
  const app = Fastify();
  app.addHook('preHandler', async (req) => {
    if (user) req.user = { email: 'u@example.org', name: 'U', ...user };
  });
  app.post('/write', async (request: FastifyRequest, reply: FastifyReply) => {
    const writable = await writableItem(request, reply, ITEM, options);
    if (!writable) return reply;
    return reply.send({ caller: writable.caller.kind, item_id: writable.row.item_id });
  });
  app.get('/written', (request, reply) => sendWrittenItem(request, reply, ITEM));
  app.post('/version', async (request, reply) => {
    const expected = expectedVersionFor(request, 4);
    return reply.send(expected.ok ? { version: expected.version ?? 'any' } : { refusal: expected.refusal.error });
  });
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readItemById).mockResolvedValue(row());
});

describe('writableItem', () => {
  it('answers 400 when neither an owner nor an acting org is named', async () => {
    vi.mocked(resolveCaller).mockReturnValue({ kind: 'none' });
    const res = await (await buildApp(undefined)).inject({ method: 'POST', url: '/write' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('MISSING_ACTING_ORG');
    expect(readItemById).not.toHaveBeenCalled();
  });

  it('answers 404 for an item that does not exist', async () => {
    vi.mocked(resolveCaller).mockReturnValue(owner);
    vi.mocked(readItemById).mockResolvedValue(null);
    const res = await (await buildApp({ id: OWNER })).inject({ method: 'POST', url: '/write' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('ITEM_NOT_FOUND');
  });

  it("lets the owner write their own item and answers 404 for someone else's", async () => {
    vi.mocked(resolveCaller).mockReturnValue(owner);
    const own = await (await buildApp({ id: OWNER })).inject({ method: 'POST', url: '/write' });
    expect(own.json()).toEqual({ caller: 'owner', item_id: ITEM });

    vi.mocked(readItemById).mockResolvedValue(row({ created_by: 'someone-else' }));
    const other = await (await buildApp({ id: OWNER })).inject({ method: 'POST', url: '/write' });
    expect(other.statusCode).toBe(404);
  });

  it('lets an admin user reach any item only where the route allows it', async () => {
    vi.mocked(resolveCaller).mockReturnValue(owner);
    vi.mocked(readItemById).mockResolvedValue(row({ created_by: 'someone-else' }));
    const admin = { id: OWNER, role: 'admin' };
    expect((await (await buildApp(admin, { adminBypass: true })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(200);
    expect((await (await buildApp(admin)).inject({ method: 'POST', url: '/write' })).statusCode).toBe(404);
    expect((await (await buildApp({ id: OWNER }, { adminBypass: true })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(404);
  });

  it('lets an org write an item in its custody, never a minor profile', async () => {
    vi.mocked(resolveCaller).mockReturnValue(aggregator);
    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'reach' } as never);
    const held = await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' });
    expect(held.json()).toEqual({ caller: 'org', item_id: ITEM });
    expect(checkOrgReach).toHaveBeenCalledWith({ callerOrgId: 'org-agg', custodianOrgId: 'org-custodian' }, expect.anything());

    vi.mocked(readItemById).mockResolvedValue(row({ subject_birth_year: MINOR_YEAR }));
    const minor = await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' });
    expect(minor.statusCode).toBe(404);
  });

  it('answers 404 outside the org tree and 503 when the tree cannot be read', async () => {
    vi.mocked(resolveCaller).mockReturnValue(aggregator);
    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'no_reach' } as never);
    expect((await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(404);

    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'unavailable', reason: 'down' } as never);
    const down = await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' });
    expect(down.statusCode).toBe(503);
    expect(down.json().error).toBe('PERMISSIONS_UNAVAILABLE');
  });

  it('gives a network_service org its network-wide reach, minors included, only with the bypass', async () => {
    vi.mocked(resolveCaller).mockReturnValue(networkService);
    vi.mocked(readItemById).mockResolvedValue(row({ subject_birth_year: MINOR_YEAR, custodian_org_id: null }));
    const res = await (await buildApp({ id: SERVICE_ACCOUNT }, { networkServiceBypass: true })).inject({ method: 'POST', url: '/write' });
    expect(res.statusCode).toBe(200);
    expect(checkOrgReach).not.toHaveBeenCalled();
  });

  it('holds a network_service org without the bypass to what its service account created or holds', async () => {
    vi.mocked(resolveCaller).mockReturnValue(networkService);
    vi.mocked(readItemById).mockResolvedValue(row({ created_by: SERVICE_ACCOUNT, custodian_org_id: null }));
    expect((await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(200);

    vi.mocked(readItemById).mockResolvedValue(row({ custodian_org_id: null }));
    expect((await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(404);

    vi.mocked(readItemById).mockResolvedValue(row());
    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'reach' } as never);
    expect((await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(200);

    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'no_reach' } as never);
    expect((await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(404);

    vi.mocked(checkOrgReach).mockResolvedValue({ kind: 'unavailable', reason: 'down' } as never);
    expect((await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(503);

    vi.mocked(readItemById).mockResolvedValue(row({ subject_birth_year: MINOR_YEAR, created_by: SERVICE_ACCOUNT }));
    expect((await (await buildApp({ id: SERVICE_ACCOUNT })).inject({ method: 'POST', url: '/write' })).statusCode).toBe(404);
  });
});

describe('If-Match', () => {
  it('parses missing, any, strong write and read tags, and refuses weak or listed tags', () => {
    expect(parseItemIfMatch(undefined)).toEqual({ kind: 'missing' });
    expect(parseItemIfMatch('  ')).toEqual({ kind: 'missing' });
    expect(parseItemIfMatch('*')).toEqual({ kind: 'any' });
    expect(parseItemIfMatch('"7"')).toEqual({ kind: 'version', version: 7 });
    expect(parseItemIfMatch('"7-0a1b2c3d"')).toEqual({ kind: 'version', version: 7 });
    expect(parseItemIfMatch('W/"7"')).toEqual({ kind: 'version', version: null });
    expect(parseItemIfMatch('"7", "8"')).toEqual({ kind: 'version', version: null });
    expect(parseItemIfMatch(['"7"', '"8"'])).toEqual({ kind: 'version', version: null });
  });

  it('answers 428 without If-Match, 412 on a stale tag, and the version to write on a match', async () => {
    const app = await buildApp(undefined);
    const send = async (tag?: string) =>
      (await app.inject({ method: 'POST', url: '/version', headers: tag === undefined ? {} : { 'if-match': tag } })).json();
    expect(await send()).toEqual({ refusal: 'IF_MATCH_REQUIRED' });
    expect(await send('"3"')).toEqual({ refusal: 'VERSION_MISMATCH' });
    expect(await send('"4"')).toEqual({ version: 4 });
    expect(await send('*')).toEqual({ version: 'any' });
  });
});

describe('sendWrittenItem', () => {
  it('answers the item as it now stands with a strong ETag', async () => {
    const res = await (await buildApp(undefined)).inject({ method: 'GET', url: '/written' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).toBe('"4"');
    expect(res.json()).toMatchObject({ item_id: ITEM, version: 4 });
  });

  it('answers 404 when the item went between the write and the read', async () => {
    vi.mocked(readItemById).mockResolvedValue(null);
    const res = await (await buildApp(undefined)).inject({ method: 'GET', url: '/written' });
    expect(res.statusCode).toBe(404);
  });
});

describe('toResourceError', () => {
  it('names the existing profile on PROFILE_EXISTS', () => {
    expect(toResourceError(409, { error: 'PROFILE_EXISTS', item_id: ITEM })).toEqual({
      status: 409,
      errors: [{ code: 'profile_exists', item_id: ITEM }],
    });
  });

  it('answers invalid item state as 422 with one pointer per field', () => {
    expect(toResourceError(400, { error: 'INVALID_ITEM_STATE', fields: { name: 'is required' } })).toEqual({
      status: 422,
      errors: [{ code: 'invalid', pointer: '/item_state/name', detail: 'is required' }],
    });
    expect(toResourceError(400, { error: 'INVALID_ITEM_STATE', fields: 'not a map' })).toEqual({ status: 422, errors: [] });
  });

  it('answers the profile limit as 422 and keeps any other status', () => {
    expect(toResourceError(409, { error: 'PROFILE_LIMIT_REACHED' })).toEqual({ status: 422, errors: [] });
    expect(toResourceError(409, { error: 'PROFILE_EXISTS' })).toEqual({ status: 409, errors: [] });
    expect(toResourceError(503, { error: 42 })).toEqual({ status: 503, errors: [] });
  });
});

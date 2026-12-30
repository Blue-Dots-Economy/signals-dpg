import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

loadEnv({
  path: fileURLToPath(new URL('../../scripts/dump_openapi.env', import.meta.url)),
  override: true,
});

/** The caller's account id: the failed query is sent it. */
const CALLER = '11111111-1111-4111-8111-111111111111';

const written: string[] = [];

vi.mock('@/request_log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/request_log')>();
  const stream = new Writable({
    write(chunk, _encoding, done) {
      written.push(String(chunk));
      done();
    },
  });
  return {
    ...actual,
    requestLogOptions: { ...actual.requestLogOptions, logger: { ...actual.requestLogOptions.logger, stream } },
  };
});
vi.mock('@api/plugins/auth/verify_api_key', () => ({
  verifyApiKey: async () => ({ valid: true, userId: CALLER }),
}));

const errorLines = () =>
  written
    .join('')
    .split('\n')
    .filter(Boolean)
    .map((line): Record<string, unknown> => JSON.parse(line))
    .filter((line) => Number(line.level) >= 50);

/** A route of the real app that has no error handler of its own. */
describe('an unexpected error on GET /api/v1/user/domains', () => {
  let app: FastifyInstance;
  let pool: typeof import('@api/db/postgres/drizzle_config').pool;

  beforeAll(async () => {
    const { buildApp } = await import('@/app');
    ({ pool } = await import('@api/db/postgres/drizzle_config'));
    app = await buildApp();
    await app.ready();
  }, 30_000);
  afterEach(() => {
    vi.restoreAllMocks();
    written.length = 0;
  });
  afterAll(() => app.close());

  /** The key owner's lookup finds nobody; the handler's own query fails with `cause`. */
  const callWith = (cause: Error) => {
    vi.spyOn(pool, 'query')
      .mockImplementationOnce(async () => ({ rows: [] }))
      .mockImplementation(async () => {
        throw cause;
      });
    written.length = 0;
    return app.inject({ url: '/api/v1/user/domains', headers: { 'x-api-key': 'k', 'x-request-id': 'trace-1' } });
  };

  it('answers the standard 500 and logs the cause once, without the values of the query', async () => {
    const res = await callWith(
      Object.assign(new Error(`invalid input ${CALLER}`), { code: '22P02', detail: CALLER, table: 'account' }),
    );

    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toEqual({
      type: 'https://docs.bluedotseconomy.org/errors/internal_error',
      title: 'Internal Server Error',
      status: 500,
      detail: 'The request could not be completed.',
      code: 'internal_error',
      request_id: 'trace-1',
      error: 'INTERNAL_ERROR',
      message: 'The request could not be completed.',
    });
    expect(errorLines()).toEqual([
      expect.objectContaining({
        reqId: 'trace-1',
        err: expect.objectContaining({ type: 'DrizzleQueryError', code: '22P02', table: 'account' }),
      }),
    ]);
    expect(written.join('')).not.toContain(CALLER);
  });

  it('logs why the database could not be reached', async () => {
    const res = await callWith(
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', errno: -61 }),
    );
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(errorLines())).toContain('connect ECONNREFUSED 127.0.0.1:5432');
    expect(written.join('')).not.toContain(CALLER);
  });
});

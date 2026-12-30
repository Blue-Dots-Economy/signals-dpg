import { Writable } from 'node:stream';
import { describe, it, expect } from 'vitest';
import { DatabaseError } from '@dpg/database';
import { DrizzleQueryError } from 'drizzle-orm';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { requestIdOptions } from '@/request_id';
import { requestLogOptions } from '@/request_log';

type LogLine = { msg: string; reqId?: string; req?: { method: string; url: string }; res?: { statusCode: number } };

/** An app with the real log options, and the lines it wrote. */
function loggingApp() {
  const written: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      written.push(String(chunk));
      done();
    },
  });
  const app = Fastify({
    ...requestIdOptions,
    ...requestLogOptions,
    logger: { ...requestLogOptions.logger, stream },
  });
  return { app, lines: () => written.join('').trim().split('\n').map((line): unknown => JSON.parse(line)) };
}

async function logLinesFor(url: string): Promise<LogLine[]> {
  const { app, lines } = loggingApp();
  app.get('/ping', async () => ({ ok: true }));
  await app.inject({ method: 'GET', url, headers: { 'x-request-id': 'trace-1' } });
  await app.close();
  return lines() as LogLine[];
}

describe('request logs', () => {
  it('logs the path without the query string', async () => {
    const lines = await logLinesFor('/ping?q=hidden-value');
    expect(lines).toEqual([
      expect.objectContaining({
        msg: 'incoming request',
        reqId: 'trace-1',
        req: expect.objectContaining({ method: 'GET', url: '/ping' }),
      }),
      expect.objectContaining({ msg: 'request completed', reqId: 'trace-1', res: { statusCode: 200 } }),
    ]);
    expect(JSON.stringify(lines)).not.toContain('hidden-value');
  });

  it('leaves the query string out for an unknown route too', async () => {
    const lines = await logLinesFor('/nope?q=hidden-value');
    expect(lines.map((line) => line.msg)).toContain('Route GET:/nope not found');
    expect(JSON.stringify(lines)).not.toContain('hidden-value');
  });
});

/** As the database reports a duplicate: its message, detail and query all hold the value. */
const uniqueViolation = () =>
  Object.assign(new DatabaseError('duplicate key "hidden-value"', 10, 'error'), {
    code: '23505',
    detail: 'Key (phone)=(hidden-value) already exists.',
    table: 'account_contact',
    constraint: 'account_contact_value_uq',
  });
const failedQuery = (cause: Error = uniqueViolation()) =>
  new DrizzleQueryError('insert into account_contact values ($1)', ['hidden-value'], cause);

/** What one call to the app's logger wrote. */
function logged(write: (log: FastifyBaseLogger) => void): unknown {
  const { app, lines } = loggingApp();
  write(app.log);
  const [line] = lines();
  expect(JSON.stringify(line)).not.toContain('hidden-value');
  return line;
}

const SAFE = {
  type: 'DrizzleQueryError',
  message: 'Database query failed: Database error 23505',
  code: '23505',
  table: 'account_contact',
  constraint: 'account_contact_value_uq',
  stack: expect.stringMatching(/^DrizzleQueryError: Database query failed\n +at .+\ncaused by: DatabaseError: Database error 23505\n +at /s),
};

describe('a failed query in the logs', () => {
  it.each<[string, (log: FastifyBaseLogger, err: Error) => void, Record<string, unknown>]>([
    ['{ err } with a message', (log, err) => log.error({ err, op: 'save' }, 'save failed'), { msg: 'save failed', err: SAFE, op: 'save' }],
    ['{ err } without a message', (log, err) => log.error({ err }), { msg: SAFE.message, err: SAFE }],
    ['a bare error', (log, err) => log.error(err), { msg: SAFE.message, err: SAFE }],
    ['a bare error with a message', (log, err) => log.error(err, 'save failed'), { msg: 'save failed', err: SAFE }],
    ['{ err } with its own message repeated', (log, err) => log.error({ err }, err.message), { msg: SAFE.message, err: SAFE }],
    ['{ error }', (log, err) => log.error({ error: err }, 'save failed'), { msg: 'save failed', error: SAFE }],
    ['a child logger', (log, err) => log.child({ reqId: 'r' }).warn({ err }, 'save failed'), { reqId: 'r', msg: 'save failed', err: SAFE }],
    ['a child logger, bare', (log, err) => log.child({ reqId: 'r' }).error(err), { reqId: 'r', msg: SAFE.message, err: SAFE }],
  ])('%s keeps the type, code, table and constraint only', (_name, write, expected) => {
    expect(logged((log) => write(log, failedQuery()))).toMatchObject(expected);
  });

  it('writes nothing else of the error', () => {
    const line = logged((log) => log.error({ err: failedQuery() }, 'x'));
    expect(Object.keys((line as { err: object }).err).sort()).toEqual(Object.keys(SAFE).sort());
  });

  it("Fastify's own error line", async () => {
    const { app, lines } = loggingApp();
    app.get('/fails', async () => {
      throw failedQuery();
    });
    await app.inject('/fails');
    expect(lines()).toContainEqual(expect.objectContaining({ msg: SAFE.message, err: expect.objectContaining(SAFE) }));
    expect(JSON.stringify(lines())).not.toContain('hidden-value');
  });

  it('a database error that no query error wraps', () => {
    expect(logged((log) => log.error({ err: uniqueViolation() }, 'x'))).toMatchObject({
      err: { type: 'DatabaseError', message: 'Database error 23505', code: '23505', table: 'account_contact' },
    });
  });

  it('inside other errors, at any depth', () => {
    const err = new TypeError('could not save', { cause: new Error('write failed', { cause: failedQuery() }) });
    expect(logged((log) => log.error({ err }, 'x'))).toMatchObject({
      err: {
        type: 'TypeError',
        message: 'could not save: write failed: Database query failed: Database error 23505',
        code: '23505',
        table: 'account_contact',
        constraint: 'account_contact_value_uq',
        stack: expect.stringContaining('caused by: Error: write failed'),
      },
    });
  });

  it('inside an AggregateError', () => {
    const err = new AggregateError([new Error('first'), failedQuery()], 'both failed');
    expect(logged((log) => log.error({ err }, 'x'))).toMatchObject({
      err: { type: 'AggregateError', code: '23505', message: 'both failed: first: Database query failed: Database error 23505' },
    });
  });

  it('survives causes that form a circle', () => {
    const inner = new Error('inner');
    inner.cause = failedQuery(inner);
    expect(logged((log) => log.error({ err: inner }, 'x'))).toMatchObject({ err: { message: 'inner: Database query failed' } });
  });

  it('leaves the stack out when the message cannot be cut from it', () => {
    const cause = uniqueViolation();
    const err = failedQuery(cause);
    expect(cause.stack).toContain('hidden-value');
    cause.message = 'changed later';
    expect(logged((log) => log.error({ err }, 'x'))).toMatchObject({
      err: { stack: expect.stringMatching(/caused by: DatabaseError: Database error 23505$/) },
    });
  });

  it('leaves the stack out when the message was emptied', () => {
    const err = uniqueViolation();
    expect(err.stack).toContain('hidden-value');
    err.message = '';
    expect(logged((log) => log.error({ err }, 'x'))).toMatchObject({ err: { stack: 'DatabaseError: Database error 23505' } });
  });

  it('fills in the arguments of the message', () => {
    expect(logged((log) => log.error({ err: failedQuery() }, 'save %s failed', 'one'))).toMatchObject({
      msg: 'save one failed',
      err: SAFE,
    });
  });

  it('names the column', () => {
    const err = Object.assign(new DatabaseError('null value, hidden-value', 10, 'error'), { code: '23502', column: 'name' });
    expect(logged((log) => log.error({ err }, 'x'))).toMatchObject({ err: { code: '23502', column: 'name' } });
  });

  it.each([
    ['08P01', 'invalid frontend message type 0'],
    ['28P01', 'password authentication failed for user "api"'],
    ['3D000', 'database "signals" does not exist'],
    ['53300', 'sorry, too many clients already'],
    ['57014', 'canceling statement due to statement timeout'],
  ])('keeps what the server says about itself (%s), and still no detail', (code, message) => {
    const cause = Object.assign(new DatabaseError(message, 10, 'error'), {
      code,
      detail: 'hidden-value',
      where: 'parameter $1 = hidden-value',
    });
    expect(logged((log) => log.error({ err: failedQuery(cause) }, 'x'))).toMatchObject({
      err: { code, message: `Database query failed: ${message}`, stack: expect.stringContaining(`DatabaseError: ${message}\n`) },
    });
    const alone = logged((log) => log.error({ err: cause }, 'x')) as { err: object };
    expect(alone).toMatchObject({ err: { code, message } });
    expect(Object.keys(alone.err).sort()).toEqual(['code', 'message', 'stack', 'type']);
  });

  it.each(['P0001', '22P02', '42501', '54000'])('drops the message of any other code (%s)', (code) => {
    const err = Object.assign(new DatabaseError('hidden-value', 10, 'error'), { code });
    expect(logged((log) => log.error({ err }, 'x'))).toMatchObject({ err: { code, message: `Database error ${code}` } });
  });

  it('keeps why the database could not be reached', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED', errno: -61 });
    expect(logged((log) => log.error({ err: failedQuery(refused) }, 'x'))).toMatchObject({
      err: {
        type: 'DrizzleQueryError',
        code: 'ECONNREFUSED',
        message: 'Database query failed: connect ECONNREFUSED 10.0.0.1:5432',
        stack: expect.stringContaining('caused by: Error: connect ECONNREFUSED 10.0.0.1:5432'),
      },
    });
  });

  it('keeps it when every address refused, and for a timeout', () => {
    const refused = Object.assign(
      new AggregateError([new Error('connect ECONNREFUSED ::1:5432'), new Error('connect ECONNREFUSED 127.0.0.1:5432')]),
      { code: 'ECONNREFUSED' },
    );
    expect(logged((log) => log.error({ err: failedQuery(refused) }, 'x'))).toMatchObject({
      err: {
        code: 'ECONNREFUSED',
        message: 'Database query failed: connect ECONNREFUSED ::1:5432: connect ECONNREFUSED 127.0.0.1:5432',
      },
    });
    const timeout = new Error('timeout exceeded when trying to connect');
    expect(logged((log) => log.error({ err: failedQuery(timeout) }, 'x'))).toMatchObject({
      err: { message: 'Database query failed: timeout exceeded when trying to connect' },
    });
  });
});

describe('an error that cannot be described', () => {
  const UNDESCRIBED = 'The error could not be described';
  const throwing = (key: string) =>
    Object.defineProperty(failedQuery(), key, {
      get: () => {
        throw new Error('hidden-value');
      },
    });

  it.each([
    ['its code cannot be read', throwing('code')],
    ['its message cannot be read', throwing('message')],
    ['a cause cannot be read', new Error('hidden-value', { cause: throwing('cause') })],
  ])('logs a fixed text and the rest of the line when %s', (_name, err) => {
    expect(logged((log) => log.error({ err, op: 'save' }, 'save failed'))).toMatchObject({
      msg: 'save failed',
      op: 'save',
      err: UNDESCRIBED,
    });
    expect(logged((log) => log.error(err))).toMatchObject({ err: UNDESCRIBED });
  });

  it('does not repeat its message as the text of the line', () => {
    const err = throwing('code');
    expect(logged((log) => log.error({ err }, err.message))).toMatchObject({ msg: UNDESCRIBED, err: UNDESCRIBED });
  });

  it('a field that cannot be read', () => {
    const fields = Object.defineProperty({ op: 'save' }, 'err', {
      enumerable: true,
      get: () => {
        throw new Error('hidden-value');
      },
    });
    expect(logged((log) => log.error(fields, 'save failed'))).toMatchObject({ msg: 'save failed', op: 'save', err: UNDESCRIBED });
  });

  it('an AggregateError without its errors is described from its causes', () => {
    const err = new AggregateError([], 'both failed', { cause: failedQuery() });
    Reflect.deleteProperty(err, 'errors');
    expect(logged((log) => log.error({ err }, 'x'))).toMatchObject({
      err: { type: 'AggregateError', message: `both failed: ${SAFE.message}` },
    });
    const plain = new AggregateError([], 'both failed');
    Reflect.deleteProperty(plain, 'errors');
    expect(logged((log) => log.error({ err: plain }, 'x'))).toMatchObject({ err: { message: 'both failed' } });
  });
});

describe('any other error in the logs', () => {
  const cases: [string, () => Error][] = [
    ['a plain error', () => new Error('boom')],
    ['one with fields and a cause', () => Object.assign(new TypeError('boom', { cause: new Error('why') }), { statusCode: 503, details: { a: 1 } })],
    ['a system error with a short code', () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' })],
  ];
  it.each(cases)('%s is logged as Fastify logs it', (_name, make) => {
    const err = make();
    const written: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        written.push(String(chunk));
        done();
      },
    });
    const { app, lines } = loggingApp();
    for (const log of [Fastify({ logger: { stream } }).log, app.log]) {
      log.error(err);
      log.error({ err });
      log.error({ err, a: 1 }, 'x');
      log.error({ error: err }, 'x');
      log.error('only text');
    }
    const untimed = (line: unknown) => ({ ...(line as object), time: 0 });
    expect(lines().map(untimed)).toEqual(written.map((line) => untimed(JSON.parse(line))));
  });
});

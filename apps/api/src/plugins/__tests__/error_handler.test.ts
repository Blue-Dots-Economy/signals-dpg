import { Writable } from 'node:stream';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it } from 'vitest';
import z from '@dpg/schemas';
import { registerErrorHandler } from '@/plugins/error_handler';
import { registerRawBodyCapture } from '@/plugins/raw_body';

const JSON_TYPE = { 'content-type': 'application/json' };
const PROBLEM = {
  type: 'https://docs.bluedotseconomy.org/errors/internal_error',
  title: 'Internal Server Error',
  status: 500,
  detail: 'The request could not be completed.',
  code: 'internal_error',
  request_id: 'trace-1',
  error: 'INTERNAL_ERROR',
  message: 'The request could not be completed.',
};

const opened: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()));
});

/** An app wired as buildApp does, with or without the error handler. */
function appWith(standard: boolean) {
  const written: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      written.push(String(chunk));
      done();
    },
  });
  const app = Fastify({ logger: { stream }, genReqId: () => 'trace-1' }).withTypeProvider<ZodTypeProvider>();
  opened.push(app);
  if (standard) registerErrorHandler(app);
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerRawBodyCapture(app);

  const schema = { body: z.object({ name: z.string() }) };
  app.post('/typed', { schema }, async () => ({ ok: true }));
  app.post('/small', { bodyLimit: 5 }, async () => ({ ok: true }));
  app.post(
    '/described',
    { schema: { ...schema, response: { 400: z.object({ message: z.string() }) } } },
    async (_request, reply) => reply.code(400).send({ message: 'unused' }),
  );
  const throwing = (url: string, thrown: unknown) =>
    app.get(url, async () => {
      throw thrown;
    });
  throwing('/status-code', Object.assign(new Error('No such thing'), { statusCode: 404, code: 'NO_THING' }));
  throwing('/status', Object.assign(new Error('Taken'), { status: 409 }));
  throwing('/text-status-code', Object.assign(new Error('No such thing'), { statusCode: '404' }));
  throwing('/text-status', Object.assign(new Error('Taken'), { status: '409' }));
  throwing('/text-503', Object.assign(new Error('internal text'), { statusCode: '503' }));
  throwing('/null', null);
  throwing('/headers', Object.assign(new Error('Slow down'), { statusCode: 429, headers: { 'retry-after': '7' } }));
  throwing('/not-an-error', { statusCode: 422, message: 'Plain object' });
  throwing('/boom', new Error('internal text'));
  throwing('/503', Object.assign(new Error('internal text'), { statusCode: 503 }));
  throwing('/upstream', Object.assign(new Error('internal text'), { status: 502 }));
  throwing('/thrown-text', 'internal text');
  app.get('/reply-code', async (_request, reply) => {
    reply.code(404);
    throw new Error('Set by the route');
  });
  app.get('/reply-404-error-500', async (_request, reply) => {
    reply.code(404);
    throw Object.assign(new Error('internal text'), { statusCode: 500 });
  });
  app.get('/reply-503-error-404', async (_request, reply) => {
    reply.code(503);
    throw Object.assign(new Error('No such thing'), { statusCode: 404 });
  });
  app.get('/reply-201', async (_request, reply) => {
    reply.code(201);
    throw new Error('internal text');
  });
  for (const [url, response] of [
    ['/other-500', { 500: z.object({ reason: z.string() }) }],
    ['/other-5xx', { '5xx': z.object({ reason: z.string() }) }],
    ['/only-200', { 200: z.object({ ok: z.boolean() }) }],
  ] as const) {
    app.get(url, { schema: { response } }, async () => {
      throw new Error('internal text');
    });
  }
  app.get('/bad-answer', { schema: { response: { 200: z.object({ ok: z.boolean() }) } } }, async (_request, reply) =>
    reply.send({ ok: 'internal text' } as never),
  );
  const errorLines = () =>
    written
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line): Record<string, unknown> => JSON.parse(line))
      .filter((line) => Number(line.level) >= 50);
  return { app, errorLines };
}

const post = (url: string, payload: string, headers: Record<string, string> = JSON_TYPE): InjectOptions => ({
  method: 'POST',
  url,
  headers,
  payload,
});

describe('4xx answers are the ones Fastify gives', () => {
  it.each<[string, InjectOptions, number, Record<string, unknown>]>([
    [
      'validation',
      post('/typed', '{}'),
      400,
      {
        statusCode: 400,
        code: 'FST_ERR_VALIDATION',
        error: 'Bad Request',
        message: 'body/name Invalid input: expected string, received undefined',
      },
    ],
    [
      'malformed JSON',
      post('/typed', '{"name"'),
      400,
      {
        statusCode: 400,
        error: 'Bad Request',
        message: "Expected ':' after property name in JSON at position 7 (line 1 column 8)",
      },
    ],
    [
      'unsupported media type',
      post('/typed', 'x', { 'content-type': 'text/csv' }),
      415,
      {
        statusCode: 415,
        code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE',
        error: 'Unsupported Media Type',
        message: 'Unsupported Media Type',
      },
    ],
    [
      'body too large',
      post('/small', '{"name":"a"}'),
      413,
      {
        statusCode: 413,
        code: 'FST_ERR_CTP_BODY_TOO_LARGE',
        error: 'Payload Too Large',
        message: 'Request body is too large',
      },
    ],
    [
      'a route that describes its 400',
      post('/described', '{}'),
      400,
      { message: 'body/name Invalid input: expected string, received undefined' },
    ],
    [
      'an error with a statusCode',
      { url: '/status-code' },
      404,
      { statusCode: 404, code: 'NO_THING', error: 'Not Found', message: 'No such thing' },
    ],
    ['an error with a status', { url: '/status' }, 409, { statusCode: 409, error: 'Conflict', message: 'Taken' }],
    [
      'an error with headers',
      { url: '/headers' },
      429,
      { statusCode: 429, error: 'Too Many Requests', message: 'Slow down' },
    ],
    [
      'a status the route set first',
      { url: '/reply-code' },
      404,
      { statusCode: 404, error: 'Not Found', message: 'Set by the route' },
    ],
    [
      'the 4xx of the error, over a 5xx the route set first',
      { url: '/reply-503-error-404' },
      404,
      { statusCode: 404, error: 'Not Found', message: 'No such thing' },
    ],
    [
      'an error with a statusCode in text',
      { url: '/text-status-code' },
      404,
      { statusCode: 404, error: 'Not Found', message: 'No such thing' },
    ],
    [
      'an error with a status in text',
      { url: '/text-status' },
      409,
      { statusCode: 409, error: 'Conflict', message: 'Taken' },
    ],
    [
      'a thrown object that is not an Error',
      { url: '/not-an-error' },
      422,
      { statusCode: 422, message: 'Plain object' },
    ],
  ])('%s', async (_name, call, status, body) => {
    const [before, after] = await Promise.all([appWith(false), appWith(true)].map(({ app }) => app.inject(call)));
    expect(after?.statusCode).toBe(status);
    expect(after?.json()).toEqual(body);
    expect(after?.body).toBe(before?.body);
    const { date: _before, ...headers } = before?.headers ?? {};
    const { date: _after, ...sameHeaders } = after?.headers ?? {};
    expect(sameHeaders).toEqual(headers);
  });
});

describe('an unexpected error answers the standard 500 and is logged once', () => {
  it.each([
    ['an error with no status', '/boom'],
    ['an error with a 5xx statusCode', '/503'],
    ['an error with a 5xx status', '/upstream'],
    ['an error with a 5xx statusCode in text', '/text-503'],
    ['the 5xx of the error, over a 4xx the route set first', '/reply-404-error-500'],
    ['a thrown string', '/thrown-text'],
    ['a thrown null', '/null'],
    ['a success status set before the error', '/reply-201'],
    ['a route whose 500 has another shape', '/other-500'],
    ['a route whose 5xx has another shape', '/other-5xx'],
    ['a route that describes no 500', '/only-200'],
    ['an answer that does not match its schema', '/bad-answer'],
  ])('%s', async (_name, url) => {
    const { app, errorLines } = appWith(true);
    const res = await app.inject({ url });
    expect(res.statusCode).toBe(500);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json()).toEqual(PROBLEM);
    expect(errorLines()).toEqual([expect.objectContaining({ msg: 'request failed unexpectedly', reqId: 'trace-1' })]);
  });

  it('leaves a route with its own handler alone', async () => {
    const { app, errorLines } = appWith(true);
    app.get(
      '/own',
      { errorHandler: (_error, _request, reply) => reply.code(500).send({ error: 'OWN' }) },
      async () => {
        throw new Error('internal text');
      },
    );
    const res = await app.inject({ url: '/own' });
    expect(res.json()).toEqual({ error: 'OWN' });
    expect(errorLines()).toEqual([]);
  });
});

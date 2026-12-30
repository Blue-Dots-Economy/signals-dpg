import { Writable } from 'node:stream';
import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { requestIdOptions } from '@/request_id';
import { requestLogOptions } from '@/request_log';

type LogLine = { msg: string; reqId?: string; req?: { method: string; url: string }; res?: { statusCode: number } };

async function logLinesFor(url: string): Promise<LogLine[]> {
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
  app.get('/ping', async () => ({ ok: true }));
  await app.inject({ method: 'GET', url, headers: { 'x-request-id': 'trace-1' } });
  await app.close();
  return written.join('').trim().split('\n').map((line) => JSON.parse(line) as LogLine);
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

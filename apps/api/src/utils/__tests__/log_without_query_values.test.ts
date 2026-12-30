import { Writable } from 'node:stream';
import { DrizzleQueryError } from 'drizzle-orm';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { logWithoutQueryValues } from '../log_without_query_values';

function logged(err: unknown): string {
  let out = '';
  const stream = new Writable({
    write(chunk, _encoding, done) {
      out += String(chunk);
      done();
    },
  });
  const app = Fastify({ logger: { level: 'info', stream } });
  logWithoutQueryValues(app.log).error({ err }, 'failed');
  return out;
}

describe('logWithoutQueryValues', () => {
  it('logs a failed query as its kind and database code only', () => {
    const cause = Object.assign(new Error('Key (name)=(Asha) exists'), { code: '23505' });
    const line = logged(new DrizzleQueryError('update items', ['Asha'], cause));
    expect(JSON.parse(line).err).toEqual({ type: 'Error', code: '23505' });
    expect(line).not.toContain('Asha');
  });

  it('keeps the message and stack of any other error', () => {
    expect(JSON.parse(logged(new Error('down'))).err).toMatchObject({
      type: 'Error',
      message: 'down',
      stack: expect.stringContaining('down'),
    });
  });
});

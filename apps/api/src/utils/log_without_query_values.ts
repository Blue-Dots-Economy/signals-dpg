import { DrizzleQueryError } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';

/**
 * A logger for calls that write personal data. A failed query's error lists the
 * values it was sent, so its `err` is logged as the kind and database code only.
 */
export function logWithoutQueryValues(log: FastifyBaseLogger): FastifyBaseLogger {
  return log.child(
    {},
    {
      serializers: {
        err: (err: Error) =>
          err instanceof DrizzleQueryError
            ? { type: err.name, code: (err.cause as { code?: string } | undefined)?.code }
            : { type: err.name, message: err.message, stack: err.stack },
      },
    },
  );
}

/**
 * Request log lines without query strings, which can hold personal data.
 *
 * @module @api/request_log
 */

import { DrizzleQueryError } from 'drizzle-orm';
import { LogController, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { requestIdOptions } from './request_id';

const pathOf = (url: string): string => url.split('?', 1)[0];

class PathOnlyLogController extends LogController {
  override routeNotFound(request: FastifyRequest, _reply: FastifyReply): void {
    request.log.info(`Route ${request.method}:${pathOf(request.url)} not found`);
  }
}

const textField = (err: Error, key: string): string | undefined => {
  const value: unknown = Reflect.get(err, key);
  return typeof value === 'string' ? value : undefined;
};

/** The five-character code Postgres gives an error. A system error such as EPIPE also has an `errno`. */
const databaseCode = (err: Error): string | undefined => {
  const code = textField(err, 'code');
  return code !== undefined && /^[0-9A-Z]{5}$/.test(code) && !('errno' in err) ? code : undefined;
};

/** The error, the errors it groups and its causes, outermost first. */
function errorChain(err: unknown, seen = new Set<Error>()): Error[] {
  if (!(err instanceof Error) || seen.has(err)) return [];
  seen.add(err);
  const grouped: unknown[] = err instanceof AggregateError ? err.errors : [];
  return [err, ...[...grouped, err.cause].flatMap((inner) => errorChain(inner, seen))];
}

/** The text to log in place of a message that can hold a query's values; undefined when the message is safe. */
function replacementMessage(err: Error): string | undefined {
  if (err instanceof DrizzleQueryError) return 'Database query failed';
  const code = databaseCode(err);
  return code === undefined ? undefined : `Database error ${code}`;
}

function stackWithoutValues(err: Error): string {
  const message = replacementMessage(err);
  if (message === undefined) return err.stack ?? '';
  // A stack starts with `name: message`. Without that, no part of it is known to be safe.
  const stack = err.stack ?? '';
  const header = `: ${err.message}`;
  const at = err.message === '' ? -1 : stack.indexOf(header);
  const frames = at === -1 ? '' : stack.slice(at + header.length);
  return `${err.constructor.name}: ${message}${frames}`;
}

/**
 * What to log for an error that is, groups or was caused by a failed query:
 * never the query, its values, or the database's own message and detail, which
 * repeat them. Undefined for any other error, which is logged as it is.
 */
function describeFailedQuery(err: unknown) {
  const chain = errorChain(err);
  const [first] = chain;
  if (first === undefined || chain.every((e) => replacementMessage(e) === undefined)) return undefined;
  const source = chain.find((e) => databaseCode(e) !== undefined);
  const details = {
    type: first.constructor.name,
    message: chain
      .map((e) => replacementMessage(e) ?? e.message)
      .filter((message) => message !== '')
      .join(': '),
    stack: chain.map(stackWithoutValues).join('\ncaused by: '),
    code: source ? databaseCode(source) : chain.map((e) => textField(e, 'code')).find((code) => code !== undefined),
    table: source && textField(source, 'table'),
    constraint: source && textField(source, 'constraint'),
  };
  // Pino's `err` serializer takes the type from `constructor`, then from `name`.
  return Object.defineProperties(details, { constructor: { value: undefined }, name: { value: details.type } });
}

type LoggerOptions = Exclude<FastifyServerOptions['logger'], boolean | undefined>;
type LogMethod = NonNullable<NonNullable<LoggerOptions['hooks']>['logMethod']>;

/** Describes each failed query in a log call's fields, and in the message when that is the error's own. */
const logWithoutQueryValues: LogMethod = function (args, method) {
  const [first, message, ...rest]: unknown[] = args;
  const fields = first instanceof Error ? { err: first } : first;
  if (typeof fields !== 'object' || fields === null) return method.apply(this, args);
  const safe: Record<string, unknown> = {};
  let text = message;
  for (const [key, value] of Object.entries(fields)) {
    const described = describeFailedQuery(value);
    if (described === undefined) continue;
    safe[key] = described;
    if (value instanceof Error && message === value.message) text = described.message;
  }
  if (Object.keys(safe).length === 0) return method.apply(this, args);
  Reflect.apply(method, this, [{ ...fields, ...safe }, text, ...rest]);
};

/**
 * Fastify server options that log a request's path and never its query string,
 * and a failed database query without its values.
 */
export const requestLogOptions = {
  logger: {
    hooks: { logMethod: logWithoutQueryValues },
    serializers: {
      // Fastify's default, with the path in place of the full address.
      req: (request: FastifyRequest) => ({
        method: request.method,
        url: pathOf(request.url),
        host: request.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort,
      }),
    },
  },
  logController: new PathOnlyLogController({ requestIdLogLabel: requestIdOptions.requestIdLogLabel }),
};

import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) headers for a route kept
 * only for older callers (docs/standards/api-standard.md, G18: at least 90
 * days' notice), with a `Link` to the route that replaces it.
 */
export function deprecatedRoute(input: { deprecatedAt: Date; sunsetAt: Date; successor: string }) {
  const deprecation = `@${Math.floor(input.deprecatedAt.getTime() / 1000)}`;
  const sunset = input.sunsetAt.toUTCString();
  const link = `<${input.successor}>; rel="successor-version"`;
  return async (_request: FastifyRequest, reply: FastifyReply) => {
    reply.header('deprecation', deprecation).header('sunset', sunset).header('link', link);
  };
}

/** The `/action/*` writes that `/actions` replaces (signals-dpg#1060). */
export const ACTION_WRITES_DEPRECATED_AT = new Date(Date.UTC(2026, 11, 22));
export const ACTION_WRITES_SUNSET_AT = new Date(Date.UTC(2027, 2, 22));

/** The special-purpose routes the standard ones replace in signals-dpg#1203. */
export const STANDARD_ROUTES_DEPRECATED_AT = new Date(Date.UTC(2026, 11, 28));
export const STANDARD_ROUTES_SUNSET_AT = new Date(Date.UTC(2027, 2, 28));

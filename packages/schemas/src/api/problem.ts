import { z } from 'zod';

/**
 * RFC 9457 problem details, the error body of docs/standards/api-standard.md (G3).
 * `code` is the snake_case machine-readable code; `type` is the docs URL made
 * from it. `error` (upper case) and `message` repeat `code` and `detail` in the
 * shape every other Signals route answers with, so existing clients keep working.
 */
export const ProblemDetails = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  code: z.string(),
  request_id: z.string(),
  error: z.string(),
  message: z.string(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

/**
 * An error response a route declares: problem details from the route itself,
 * or the older `{ error, message }` body that shared middleware (auth,
 * acting-org, body validation) still sends before the handler runs.
 */
export const ProblemResponse = ProblemDetails.partial().extend({
  error: z.string(),
  message: z.string(),
});

export const PROBLEM_TYPE_BASE = 'https://docs.bluedotseconomy.org/errors/';

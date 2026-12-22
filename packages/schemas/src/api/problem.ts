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
 * OpenAPI marker read by the API's document transform: this status is sent as
 * problem details by the route AND as `application/json` `{ code?, error,
 * message }` by shared middleware (auth, acting-org) before the route runs, so
 * the document lists both content types.
 */
export const ALSO_LEGACY_JSON = 'x-also-legacy-json';

/**
 * An error status a route answers with problem details and nothing else.
 */
export const ProblemResponse = ProblemDetails;

/**
 * An error status that also comes from shared middleware in the older
 * `{ code?, error, message }` shape. Both bodies serialize through it.
 */
export const ProblemOrLegacyResponse = ProblemDetails.partial()
  .extend({ error: z.string(), message: z.string() })
  .meta({ [ALSO_LEGACY_JSON]: true });

/** One input behind a problem: `pointer` names the field, or `item_id` the record. */
export const ProblemError = z.object({
  code: z.string(),
  pointer: z.string().optional(),
  detail: z.string().optional(),
  item_id: z.string().optional(),
});
export type ProblemError = z.infer<typeof ProblemError>;

/**
 * `ProblemOrLegacyResponse` that may also name the inputs behind it in
 * `errors[]` (G3), for a status that shared code still answers in the older shape.
 */
export const ProblemOrLegacyWithErrors = ProblemDetails.partial()
  .extend({ error: z.string(), message: z.string(), errors: z.array(ProblemError).optional() })
  .meta({ [ALSO_LEGACY_JSON]: true });

export const PROBLEM_TYPE_BASE = 'https://docs.bluedotseconomy.org/errors/';

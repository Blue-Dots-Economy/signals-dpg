import { z } from 'zod';

/**
 * RFC 9457 problem details, the error body of docs/standards/api-standard.md (G3).
 * `code` is the snake_case machine-readable code clients branch on; `type` is
 * the docs URL made from it.
 */
export const ProblemDetails = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  code: z.string(),
  request_id: z.string(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

export const PROBLEM_TYPE_BASE = 'https://docs.bluedotseconomy.org/errors/';

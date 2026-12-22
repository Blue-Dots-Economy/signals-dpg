import { isAxiosError } from 'axios';

/**
 * The bulk envelope reserves `status` for the per-item discriminant, so a
 * response type with its own `status` field would collide with it; this makes
 * that a compile-time error.
 */
type NoStatusField<T> = T extends { status: unknown } ? never : T;

interface BulkItemError {
  index: number;
  status: 'error';
  error: string;
  /** `/actions` batches: the snake_case form of the standard `error` code. */
  code?: string;
  message: string;
  /** Per-field messages, keyed by dotted path, for a failed schema check. */
  fields?: Record<string, string>;
  /** Masked guardian contact, on GUARDIAN_OTP_REQUIRED. */
  sent_to?: string;
}
type BulkResult<T> = ({ index: number; status: 'success' } & T) | BulkItemError;

export interface BulkEnvelope<T> {
  results: BulkResult<T>[];
  summary: { total: number; succeeded: number; failed: number };
}

/**
 * Thrown when a single action failed (`action-api`, or a component re-raising a
 * batch entry for the guardian dialog). `code` is the upper-case machine code;
 * `response` mirrors the AxiosError shape
 * (`response.data.error` / `.message`) for call-site error handling.
 */
export class BulkSingleError extends Error {
  code: string;
  // The HTTP status (e.g. 422 for an all-fail call), so callers' `status === 401`
  // checks never match a per-item failure.
  response: {
    status?: number;
    data: { error: string; message: string; fields?: Record<string, string>; sent_to?: string };
  };
  constructor(
    code: string,
    message: string,
    status?: number,
    fields?: Record<string, string>,
    sentTo?: string,
  ) {
    super(message);
    this.name = 'BulkSingleError';
    this.code = code;
    this.response = {
      status,
      data: {
        error: code,
        message,
        ...(fields ? { fields } : {}),
        ...(sentTo ? { sent_to: sentTo } : {}),
      },
    };
  }
}

/**
 * Awaits a bulk POST of several payloads and returns the full envelope,
 * including on a 422 all-fail. Request-level errors (401, network failure, 400
 * without `results`) are rethrown unchanged.
 */
export async function postBulkEnvelope<T extends object>(
  request: Promise<{ data: BulkEnvelope<NoStatusField<T>> }>,
): Promise<BulkEnvelope<T>> {
  try {
    const res = await request;
    return res.data as BulkEnvelope<T>;
  } catch (err) {
    if (
      isAxiosError(err) &&
      err.response?.data &&
      Array.isArray((err.response.data as Partial<BulkEnvelope<NoStatusField<T>>>).results)
    ) {
      return err.response.data as BulkEnvelope<T>;
    }
    throw err;
  }
}

/** The request indices (echoed by the server as `index`) of items that failed. */
export function bulkFailureIndices<T>(env: BulkEnvelope<T>): number[] {
  return env.results.filter((r) => r.status === 'error').map((r) => r.index);
}

/** The first per-item error message in the envelope, if any. */
/** Each distinct message of the failed items, in order, at most `limit`. */
export function bulkErrorMessages<T>(env: BulkEnvelope<T>, limit: number): string[] {
  const out: string[] = [];
  for (const r of env.results) {
    if (r.status !== 'error' || out.includes(r.message)) continue;
    out.push(r.message);
    if (out.length === limit) break;
  }
  return out;
}

export function firstBulkError<T>(env: BulkEnvelope<T>): string | null {
  const f = env.results.find((r) => r.status === 'error');
  return f && f.status === 'error' ? f.message : null;
}

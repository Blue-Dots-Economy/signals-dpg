import axios from 'axios';
import type { TFunction } from 'i18next';
import { getCsrfToken } from '@/lib/bff-session';

/** What a failed request told us, read off an axios error (or a BulkSingleError). */
export interface ApiErrorInfo {
  /** HTTP status; undefined when the request never got a response. */
  status?: number;
  /** The API's machine-readable `error` code. */
  code?: string;
  /** The API's `message`, untouched. Show only through `apiErrorMessage`. */
  message?: string;
  /** Per-field messages (`INVALID_ITEM_STATE`'s `fields`), keyed by dotted path. */
  fields?: Record<string, string>;
  /** True when the server was never reached (offline, DNS, CORS, timeout). */
  network: boolean;
  /** The API's `x-request-id`, quoted to support for a server fault. */
  requestId?: string;
}

export function readApiError(err: unknown): ApiErrorInfo {
  const response = (
    err as { response?: { status?: number; data?: unknown; headers?: Record<string, unknown> } } | null
  )?.response;
  if (!response) return { network: isConnectionError(err) };
  const data = (response.data ?? {}) as Record<string, unknown>;
  const fields = fieldsOf(data.fields) ?? problemFields(data.errors) ?? requestSchemaFields(data.message);
  return {
    status: response.status,
    code: readCode(data),
    message: typeof data.message === 'string' ? data.message : undefined,
    fields,
    network: false,
    ...(typeof response.headers?.['x-request-id'] === 'string'
      ? { requestId: response.headers['x-request-id'] }
      : {}),
  };
}

/** Whether a request with no response never reached the server. */
function isConnectionError(err: unknown): boolean {
  // A cancelled request (closed dialog, aborted query) is not a connection problem.
  const cancelled = axios.isCancel(err) || (axios.isAxiosError(err) && err.code === 'ERR_CANCELED');
  if (cancelled) return false;
  return axios.isAxiosError(err) || (err instanceof TypeError && /fetch|network/i.test(err.message));
}

/** The body's `fields` object, its string entries only; undefined when none. */
function fieldsOf(rawFields: unknown): Record<string, string> | undefined {
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return undefined;
  const fields = Object.fromEntries(
    Object.entries(rawFields as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  return Object.keys(fields).length === 0 ? undefined : fields;
}

/**
 * A problem body (RFC 9457) names each bad `item_state` field in `errors[]`
 * by JSON pointer: `/item_state/address/city` is the form's `address.city`.
 */
function problemFields(errors: unknown): Record<string, string> | undefined {
  if (!Array.isArray(errors)) return undefined;
  let fields: Record<string, string> | undefined;
  for (const entry of errors) {
    const field = problemField(entry);
    if (!field) continue;
    fields ??= {};
    fields[field[0]] = field[1];
  }
  return fields;
}

/** One `errors[]` entry as [dotted field, detail], when it names an `item_state` field. */
function problemField(entry: unknown): [string, string] | null {
  if (typeof entry !== 'object' || entry === null || !('pointer' in entry) || !('detail' in entry)) return null;
  const { pointer, detail } = entry;
  if (typeof pointer !== 'string' || typeof detail !== 'string') return null;
  const match = /^\/item_state\/(.+)$/.exec(pointer);
  return match ? [match[1]!.replaceAll('/', '.'), detail] : null;
}

/** Fastify's request-schema 400: "body/guardianEmail Invalid email, body/name …". */
function requestSchemaFields(message: unknown): Record<string, string> | undefined {
  if (typeof message !== 'string') return undefined;
  let fields: Record<string, string> | undefined;
  for (const m of message.matchAll(/(?:^|, )body\/([\w./]+) ([^,]+)/g)) {
    fields ??= {};
    fields[m[1]!.replaceAll('/', '.')] = m[2]!.trim();
  }
  return fields;
}

/**
 * True when a server `message` is a sentence a person can read: not JSON, not
 * axios/HTTP text, not a machine code, not raw validator output.
 */
export function isReadableServerMessage(message: string | undefined): message is string {
  if (!message) return false;
  const m = message.trim();
  if (m.length === 0 || m.length > 200) return false;
  if (/[{}[\]<>]/.test(m) || /^(body|querystring|params|headers)\//.test(m)) return false;
  if (/^[A-Za-z0-9]+(_[A-Za-z0-9]+)+$/.test(m)) return false;
  if (/request failed|status code|network error|http error|^invalid [\w ]+:|\bmust (match|have|be|not|NOT)\b/i.test(m)) {
    return false;
  }
  return true;
}

/**
 * One short, human message for a failed request that is not about a specific
 * field. Status-level failures get shared copy; a 4xx keeps the server's own
 * sentence when it is readable, else `fallback`.
 */
const CODE_SHAPE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

/**
 * The machine code. Most routes put it in `error`; sign-in refusals send
 * `{ code, error: 'Forbidden' }`, so `code` is used when `error` is not one.
 */
function readCode(data: Record<string, unknown>): string | undefined {
  if (typeof data.error === 'string' && CODE_SHAPE.test(data.error)) return data.error;
  // A problem body (RFC 9457) without the upper-case `error` alias gives only
  // the snake_case `code`; every branch matches on the upper-case form.
  if (typeof data.code === 'string') {
    const code = data.code.toUpperCase();
    if (CODE_SHAPE.test(code) || typeof data.error !== 'string') return code;
  }
  return typeof data.error === 'string' ? data.error : undefined;
}

/**
 * Codes whose meaning is about the person, not the request, so they get their
 * own plain message in every language. Checked before the status, because some
 * are 403s that would otherwise read as "no permission".
 */
const CODE_MESSAGES: Readonly<Record<string, readonly [key: string, english: string]>> = {
  MINOR_ACCOUNT: [
    'errors.minor_account',
    'If you are 18 or under, a parent or guardian must sign in with their own phone number or email and create your profile.',
  ],
  GUARDIAN_MUST_BE_ADULT: [
    'errors.guardian_must_be_adult',
    "Only an adult can confirm for a child. Add your year of birth to your account, then try again.",
  ],
  OWNER_CONTACT_UNVERIFIED: [
    'errors.owner_contact_unverified',
    'We need a verified phone number or email on your account to send you a code. Sign in with your phone or email, then try again.',
  ],
  SUBJECT_BIRTH_YEAR_MISMATCH: [
    'errors.subject_birth_year_mismatch',
    "The child's year of birth changed after you confirmed. Confirm again with the new year.",
  ],
  U18_NOT_ALLOWED: [
    'errors.u18_not_allowed',
    "A profile for someone aged 18 or under is created by their parent or guardian, signed in to the app.",
  ],
  SUBJECT_NOT_ALLOWED_ON_DOMAIN: [
    'errors.subject_not_allowed_on_domain',
    "You cannot create a child's profile for this role.",
  ],
  INVALID_SUBJECT_BIRTH_YEAR: [
    'errors.invalid_subject_birth_year',
    "A child's profile is only for someone aged 18 or under. Check the year of birth.",
  ],
  GUARDIAN_WARD_LIMIT: [
    'errors.guardian_ward_limit',
    "You have reached the most children's profiles one account can hold.",
  ],
};

/** The plain message for a code in `CODE_MESSAGES`, else undefined. */
export function codeMessage(code: string | undefined, t: TFunction): string | undefined {
  const entry = code ? CODE_MESSAGES[code] : undefined;
  return entry ? t(entry[0], entry[1]) : undefined;
}

export function apiErrorMessage(err: unknown, t: TFunction, fallback?: string): string {
  const info = readApiError(err);
  const generic = fallback ?? t('errors.generic', 'Something went wrong. Please try again.');
  const known = codeMessage(info.code, t);
  if (known) return known;
  if (info.network) {
    return t('errors.network', "Couldn't reach the server. Check your connection and try again.");
  }
  const { status } = info;
  if (status === undefined) return generic;
  // "Session ended" only makes sense if this browser held a session; a sign-in
  // screen's 401 (e.g. send-OTP) falls through to the server's own message.
  if (status === 401 && getCsrfToken() !== null) {
    return t('errors.session', 'Your session has ended. Please sign in again.');
  }
  if (status === 403) return t('errors.forbidden', "You don't have permission to do this.");
  if (status === 429) return t('errors.rate_limited', 'Too many attempts. Please wait a moment and try again.');
  if (status >= 500) {
    const server = t('errors.server', 'Something went wrong on our side. Please try again in a moment.');
    // A server fault names its request, so support can find it.
    return info.requestId
      ? `${server} ${t('errors.reference', 'Reference: {{id}}', { id: info.requestId })}`
      : server;
  }
  return isReadableServerMessage(info.message) ? info.message : generic;
}

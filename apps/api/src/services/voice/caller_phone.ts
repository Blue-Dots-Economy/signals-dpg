import { IDEMPOTENCY_KEY_PATTERN } from '@/services/idempotency';
import { parseContactPhone, parseKnownPhone } from '@/services/phone';

export type CallerPhone =
  | { ok: true; phone: string }
  | { ok: false; code: 'CALLER_PHONE_REQUIRED' | 'CALLER_PHONE_INVALID' | 'CALLER_PHONE_CONFLICT' };

/** Undefined when nothing was sent, null when it is not a phone number with its country code. */
function readPhone(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  // An unescaped `+` in a query string arrives as a space.
  const text = String(value).trim();
  // Without the `+`, only this instance's countries: a local number must not be read as a foreign one.
  const phone = text.startsWith('+') ? parseKnownPhone(text) : parseContactPhone(`+${text}`);
  return phone.ok ? phone.value : null;
}

function field(source: unknown, name: string): unknown {
  return typeof source === 'object' && source !== null ? Object.entries(source).find(([key]) => key === name)?.[1] : undefined;
}

interface CallRequest {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  query: unknown;
  body?: unknown;
}

/** The query of a read, else the body: where a platform that cannot fill a header puts the call's fields. */
function sentField(request: CallRequest, name: string): unknown {
  const isRead = request.method === 'GET' || request.method === 'HEAD';
  return field(isRead ? request.query : request.body, name);
}

/**
 * The number on the call, in E.164: from the `x-caller-phone` header, or from
 * `caller_phone` in the query of a GET or the body of any other request, for a
 * platform that cannot fill a header. Sent in both, they must agree.
 *
 * It is the bot's claim, not proof of who is calling.
 */
export function readCallerPhone(request: CallRequest): CallerPhone {
  const sent = [
    readPhone(request.headers['x-caller-phone']),
    readPhone(sentField(request, 'caller_phone')),
  ].filter((phone) => phone !== undefined);
  const [first, second] = sent;
  if (first === undefined) return { ok: false, code: 'CALLER_PHONE_REQUIRED' };
  if (first === null || second === null) return { ok: false, code: 'CALLER_PHONE_INVALID' };
  if (second !== undefined && second !== first) return { ok: false, code: 'CALLER_PHONE_CONFLICT' };
  return { ok: true, phone: first };
}

/** The platform's id for the call. Optional, so one that cannot be used is left out rather than refused. */
export function readCallId(request: CallRequest): string | undefined {
  const sent = request.headers['x-call-id'] ?? sentField(request, 'call_id');
  return typeof sent === 'string' && IDEMPOTENCY_KEY_PATTERN.test(sent) ? sent : undefined;
}

import z from '@dpg/schemas';
import { readContact } from '@/services/accounts/account_store';
import { parseKnownPhone } from '@/services/phone';
import { isAccountId } from '@/utils/account_id';
import type { VoiceRefusal } from './voice_fence';

export type VoiceCallerNumber = { ok: true; phone: string } | { ok: false; refusal: VoiceRefusal };

// The identifying fields a voice request may carry.
const IDENTIFYING = ['phone_number', 'acting_as_user_id'] as const;
type IdentifyingField = (typeof IDENTIFYING)[number];
type Location = 'body' | 'query';

const Fields = z.object({
  phone_number: z.unknown().optional(),
  acting_as_user_id: z.unknown().optional(),
});

/**
 * Where each voice route's handler reads the caller from: exactly one field
 * in exactly one location. Any other identifying field, anywhere, is refused,
 * so the fence always checks the identity the handler acts on.
 */
function sourceFor(method: string, url: string): { field: IdentifyingField; location: Location } | null {
  if (url.endsWith('/action/perform') && method === 'POST') return { field: 'acting_as_user_id', location: 'body' };
  if (url.endsWith('/admin/participant')) {
    if (method === 'POST') return { field: 'phone_number', location: 'body' };
    if (method === 'GET' || method === 'HEAD') return { field: 'phone_number', location: 'query' };
  }
  return null;
}

const refusal = (code: string, message: string): VoiceCallerNumber => ({
  ok: false,
  refusal: { status: 403, code, message },
});

const MISSING = refusal('VOICE_CALLER_NUMBER_MISSING', "The caller's phone number is required on a voice request");
const AMBIGUOUS = refusal(
  'VOICE_CALLER_NUMBER_AMBIGUOUS',
  'A voice request names the caller only in the one field this route reads',
);

const present = (data: Record<string, unknown>, field: IdentifyingField) =>
  data[field] !== undefined && data[field] !== null && data[field] !== '';

/**
 * How often each identifying field appears in the raw query string. The
 * route's query schema has already dropped keys it does not declare and kept
 * one value of a repeated key, so the parsed query alone cannot show them.
 */
function rawQueryCounts(rawUrl: string | undefined): Record<IdentifyingField, number> {
  const counts: Record<IdentifyingField, number> = { phone_number: 0, acting_as_user_id: 0 };
  if (rawUrl === undefined) return counts;
  const params = new URL(rawUrl, 'http://localhost').searchParams;
  for (const field of IDENTIFYING) counts[field] = params.getAll(field).filter((v) => v !== '').length;
  return counts;
}

/**
 * The caller's phone number, in E.164, for a voice request. The one place
 * that knows where the number comes from.
 *
 * Interim, until the architect decides how the bot proves the number
 * (decision 4 on signals-dpg#1050): the field the route's handler already
 * reads, and only that one. `POST /action/perform` takes the phone of the
 * body's `acting_as_user_id` account; `POST /admin/participant` the body's
 * `phone_number`; `GET /admin/participant` the query's `phone_number`. An
 * identifying field anywhere else (the other location, or the other field) is
 * `VOICE_CALLER_NUMBER_AMBIGUOUS`, and so is the query field given twice.
 * The raw query string is checked too, since the route's query schema drops
 * undeclared keys before this runs. It is only as trustworthy as the bot.
 * Decision 4 replaces this body with a header or a signed value; nothing else
 * changes.
 */
export async function resolveVoiceCallerNumber(request: {
  method: string;
  routeOptions?: { url?: string };
  raw?: { url?: string };
  body: unknown;
  query: unknown;
}): Promise<VoiceCallerNumber> {
  const source = sourceFor(request.method, request.routeOptions?.url ?? '');
  // The calls kept until the voice rollover ends (`GET /action/fetch`,
  // `POST /action/update-status`, `POST /item/lifecycle`) carry no caller
  // number, so they end here: a voice bot cannot use them in `enforce`.
  if (source === null) return MISSING;

  const parsed: Record<Location, Record<string, unknown>> = {
    body: Fields.safeParse(request.body).data ?? {},
    query: Fields.safeParse(request.query).data ?? {},
  };
  const rawCounts = rawQueryCounts(request.raw?.url);
  for (const field of IDENTIFYING) {
    const expectedInQuery = source.location === 'query' && field === source.field;
    if (rawCounts[field] > (expectedInQuery ? 1 : 0)) return AMBIGUOUS;
    for (const location of ['body', 'query'] as const) {
      const expected = location === source.location && field === source.field;
      if (!expected && present(parsed[location], field)) return AMBIGUOUS;
    }
  }

  const value = parsed[source.location][source.field];
  if (typeof value !== 'string' || value === '') return MISSING;
  let raw: string | null | undefined = value;
  if (source.field === 'acting_as_user_id') {
    raw = isAccountId(value) ? (await readContact(value))?.phone : null;
  }
  if (!raw) return MISSING;
  const phone = parseKnownPhone(raw);
  return phone.ok ? { ok: true, phone: phone.value } : MISSING;
}

import z from '@dpg/schemas';
import type { FastifyRequest } from 'fastify';
import { readContact } from '@/services/accounts/account_store';
import { parseKnownPhone } from '@/services/phone';
import { isAccountId } from '@/utils/account_id';
import type { VoiceRefusal } from './voice_fence';

export type VoiceCallerNumber = { ok: true; phone: string } | { ok: false; refusal: VoiceRefusal };

// Only the fields the interim source reads; anything else is ignored.
const NamedNumber = z.object({
  phone_number: z.string().optional(),
  acting_as_user_id: z.string().optional(),
});

const MISSING: VoiceCallerNumber = {
  ok: false,
  refusal: {
    status: 403,
    code: 'VOICE_CALLER_NUMBER_MISSING',
    message: "The caller's phone number is required on a voice request",
  },
};

/**
 * The caller's phone number, in E.164, for a voice request. The one place
 * that knows where the number comes from.
 *
 * Interim, until the architect decides how the bot proves the number
 * (decision 4 on signals-dpg#1050): the number the request already names,
 * the phone of the `acting_as_user_id` account (`/action/perform`) or
 * `phone_number` in the body or query (`/admin/participant`). It is only as
 * trustworthy as the bot. Decision 4 replaces this body with a header or a
 * signed value; nothing else changes.
 */
export async function resolveVoiceCallerNumber(
  request: Pick<FastifyRequest, 'body' | 'query'>,
): Promise<VoiceCallerNumber> {
  const body = NamedNumber.safeParse(request.body);
  const query = NamedNumber.safeParse(request.query);
  const named = { ...(query.success ? query.data : {}), ...(body.success ? body.data : {}) };

  let raw: string | null | undefined = named.phone_number;
  const actingAs = named.acting_as_user_id;
  if (actingAs !== undefined) {
    raw = isAccountId(actingAs) ? (await readContact(actingAs))?.phone : null;
  }
  if (!raw) return MISSING;
  const phone = parseKnownPhone(raw);
  return phone.ok ? { ok: true, phone: phone.value } : MISSING;
}

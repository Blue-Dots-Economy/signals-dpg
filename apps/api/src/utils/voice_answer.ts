import type { FastifyReply } from 'fastify';

export interface VoiceRefusal {
  code: string;
  /** Plain English, safe to say aloud. */
  message: string;
  /** What the bot should do next. */
  next_step?: string;
}

/**
 * Refuses a voice request. Voice platforms hide the body of any status but 200
 * from the bot, so a refusal the caller can act on is a 200 with `ok: false`,
 * and other statuses are for faults the caller cannot fix.
 *
 * Sent as text, because the route's own 200 schema would drop these fields.
 */
export function refuseVoiceRequest(reply: FastifyReply, refusal: VoiceRefusal, status = 200): FastifyReply {
  return reply
    .code(status)
    .type('application/json; charset=utf-8')
    .send(JSON.stringify({ ok: false, ...refusal }));
}

/** The one answer for a profile that is missing, not the caller's, or a minor's. */
export const PROFILE_NOT_FOUND: VoiceRefusal = {
  code: 'ITEM_NOT_FOUND',
  message: 'I could not find that profile.',
  next_step: "Read the caller's profiles again.",
};

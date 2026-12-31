import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type z from '@dpg/schemas';
import type { VoiceRefusal as VoiceRefusalBody } from '@dpg/schemas';

export type VoiceRefusal = Omit<z.infer<typeof VoiceRefusalBody>, 'ok'>;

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

/** People who are not helped on voice at all. */
export const CALLER_REFUSALS = {
  minor: {
    code: 'U18_NOT_ALLOWED',
    message: 'I can only help people over 18 on the phone.',
    next_step: 'Point them to the app, with their parent or guardian.',
  },
  suspended: {
    code: 'USER_BANNED',
    message: 'This account is suspended, so I cannot help with it on the phone.',
    next_step: 'Tell the caller to contact support, and end the call.',
  },
} satisfies Record<string, VoiceRefusal>;

/** The one answer for a profile that is missing, not the caller's, or a minor's. */
export const PROFILE_NOT_FOUND: VoiceRefusal = {
  code: 'ITEM_NOT_FOUND',
  message: 'I could not find that profile.',
  next_step: "Read the caller's profiles again.",
};

/**
 * Errors on a voice route, in the same body as its refusals. A wrong or missing
 * field is a 200 that names it, because the bot can ask for it again.
 */
export function voiceErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const [first] = error.validation ?? [];
  if (first) {
    const field = first.instancePath.split('/').filter(Boolean).join('.') || 'the request';
    return refuseVoiceRequest(reply, {
      code: 'INVALID_INPUT',
      message: 'Something I was given is missing or not right.',
      next_step: `Fix ${field} and try again: ${first.message ?? 'not valid'}`,
    });
  }
  const status = error.statusCode ?? 500;
  if (status >= 400 && status < 500) {
    return refuseVoiceRequest(reply, { code: 'INVALID_REQUEST', message: 'The request could not be read.' }, status);
  }
  request.log.error({ err: error }, 'voice route failed');
  return refuseVoiceRequest(reply, { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' }, 500);
}

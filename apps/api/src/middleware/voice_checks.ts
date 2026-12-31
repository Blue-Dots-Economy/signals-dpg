import z from '@dpg/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  admitVoiceNumber,
  countVoiceNumber,
  NUMBERS_WINDOW_SEC,
  overVoiceRateLimit,
  RATE_WINDOW_SEC,
} from '@/services/authz/voice_limits';
import { readCallerPhone, readCallId } from '@/services/voice/caller_phone';
import { findVoiceCaller, findVoiceProfile, type VoiceCaller, type VoiceProfile } from '@/services/voice/voice_caller';
import { signInVoiceBot } from '@/services/voice/voice_key';
import { CALLER_REFUSALS, PROFILE_NOT_FOUND, refuseVoiceRequest } from '@/utils/voice_answer';

/**
 * The checks on every `/api/v1/voice` route, attached by `registerRouteAccess`
 * so that no route can leave one out: the bot's key and its limits, the number
 * on the call, and, on a route with an `item_id` in its path, that the profile
 * is one the caller may use.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in voice bot. */
    voice_client_id?: string;
    /** The platform's id for the call, when it sent one. */
    voice_call_id?: string;
    /** Who the voice request is for. */
    voice?: VoiceCaller;
    /** The profile named in the path of a voice route. */
    voice_profile?: VoiceProfile;
  }
}

const SIGN_IN_FAILURES = {
  missing: { status: 401, code: 'UNAUTHORIZED', message: 'A voice key is required.' },
  invalid: { status: 401, code: 'INVALID_API_KEY', message: 'The voice key is not valid.' },
  limited: { status: 429, code: 'RATE_LIMITED', message: 'Too many keys were tried. Please try again later.' },
  unavailable: { status: 503, code: 'IDENTITY_PROVIDER_UNAVAILABLE', message: 'The voice key cannot be checked right now.' },
};

const CALLER_PHONE_MESSAGES = {
  CALLER_PHONE_REQUIRED: 'Send the number on the call as X-Caller-Phone or caller_phone.',
  CALLER_PHONE_INVALID: "The caller's number must be a phone number with its country code.",
  CALLER_PHONE_CONFLICT: 'X-Caller-Phone and caller_phone hold different numbers.',
};

const ItemParams = z.object({ item_id: z.string() });

export async function voice_sign_in(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  reply.header('cache-control', 'no-store');
  const signIn = await signInVoiceBot(request);
  if (!signIn.ok) {
    const { status, ...refusal } = SIGN_IN_FAILURES[signIn.reason];
    if (signIn.reason === 'limited') reply.header('retry-after', String(RATE_WINDOW_SEC));
    return refuseVoiceRequest(reply, refusal, status);
  }
  request.voice_client_id = signIn.client_id;
  // Who writes are recorded as (`requestActor`, the consent ledger).
  request.service_client_id = signIn.client_id;
  request.log = request.log.child({ voice_client_id: signIn.client_id });
  if (await overVoiceRateLimit(signIn.client_id, request.log)) return tooMany(reply, RATE_WINDOW_SEC);
  return undefined;
}

export async function voice_caller_check(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | undefined> {
  const client = request.voice_client_id;
  if (client === undefined) throw new Error('voice_caller_check ran before voice_sign_in');

  const callId = readCallId(request);
  if (callId !== undefined) {
    request.voice_call_id = callId;
    request.log = request.log.child({ voice_call_id: callId });
  }

  const number = readCallerPhone(request);
  if (!number.ok) {
    return refuseVoiceRequest(reply, { code: number.code, message: CALLER_PHONE_MESSAGES[number.code] }, 400);
  }
  const [admitted] = await Promise.all([
    admitVoiceNumber(client, number.phone, request.log),
    countVoiceNumber(client, number.phone, request.log),
  ]);
  if (!admitted) return tooMany(reply, NUMBERS_WINDOW_SEC);

  const caller = await findVoiceCaller(number.phone);
  if (typeof caller === 'string') return refuseVoiceRequest(reply, CALLER_REFUSALS[caller]);
  request.voice = caller;

  const params = ItemParams.safeParse(request.params);
  if (!params.success) return undefined;
  const profile = await findVoiceProfile(caller, params.data.item_id);
  if (profile === null) return refuseVoiceRequest(reply, PROFILE_NOT_FOUND);
  request.voice_profile = profile;
  return undefined;
}

function tooMany(reply: FastifyReply, retryAfterSec: number): FastifyReply {
  reply.header('retry-after', String(retryAfterSec));
  return refuseVoiceRequest(reply, { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' }, 429);
}

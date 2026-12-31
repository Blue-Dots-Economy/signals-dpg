import { createHash } from 'node:crypto';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import { createClientCredentialsTokenSource, TokenSourceError } from '@dpg/notification';
import { keycloakConfig } from '@/config';
import { overKeyCheckLimit } from '@/services/authz/voice_limits';
import { extractBearerToken, verifyVoiceToken, type KeycloakTokenErrorCode } from '@/utils/keycloak_token';

/**
 * Signs a voice bot in on `/api/v1/voice`. The bot sends one long-lived key,
 * `<Keycloak client id>.<client secret>`, as `x-api-key`. Signals exchanges it
 * for a token at Keycloak and remembers the result until the token ends, so a
 * client turned off in Keycloak stops working within `KEPT_MS`. A platform that
 * fetches tokens itself sends one from the same client as a bearer token.
 */
export type VoiceSignIn =
  | { ok: true; client_id: string }
  | { ok: false; reason: 'missing' | 'invalid' | 'limited' | 'unavailable' };

const KEPT_MS = 5 * 60_000;
const REFUSED_KEPT_MS = 30_000;
const KEYCLOAK_TIMEOUT_MS = 5_000;
/** Refused keys are the sender's choice, so the list is bounded. */
const MAX_KEPT = 1_000;

type Outcome = Exclude<VoiceSignIn, { reason: 'missing' | 'limited' }>;

const kept = new Map<string, { outcome: Outcome; until: number }>();
/** Checks under way, so calls arriving together ask Keycloak once. */
const running = new Map<string, Promise<VoiceSignIn>>();

/** Test seam. */
export function resetVoiceKeys(): void {
  kept.clear();
  running.clear();
}

export async function signInVoiceBot(request: FastifyRequest): Promise<VoiceSignIn> {
  const key = request.headers['x-api-key'];
  if (typeof key === 'string') return signInWithKey(key, request);
  const token = extractBearerToken(request.headers.authorization);
  if (token === undefined) return { ok: false, reason: 'missing' };
  const verified = await verifyVoiceToken(token);
  return verified.ok ? { ok: true, client_id: verified.client_id } : { ok: false, reason: reasonOf(verified.code) };
}

const reasonOf = (code: KeycloakTokenErrorCode) =>
  code === 'KEYCLOAK_UNAVAILABLE' || code === 'KEYCLOAK_NOT_CONFIGURED' ? 'unavailable' : 'invalid';

async function signInWithKey(key: string, request: FastifyRequest): Promise<VoiceSignIn> {
  const clientId = keycloakConfig.voice_client_ids.find((id) => key.startsWith(`${id}.`));
  if (clientId === undefined) return { ok: false, reason: 'invalid' };

  const id = createHash('sha256').update(key).digest('base64url');
  const known = kept.get(id);
  if (known && Date.now() < known.until) return known.outcome;

  const started = running.get(id);
  if (started) return started;
  const check = checkKey(id, clientId, key.slice(clientId.length + 1), request).finally(() => running.delete(id));
  running.set(id, check);
  return check;
}

async function checkKey(id: string, clientId: string, secret: string, request: FastifyRequest): Promise<VoiceSignIn> {
  if (await overKeyCheckLimit(request.ip, request.log)) return { ok: false, reason: 'limited' };
  const { outcome, until } = await askKeycloak(clientId, secret, request.log);
  if (until !== undefined) {
    if (kept.size >= MAX_KEPT) forgetRefused();
    kept.set(id, { outcome, until });
  }
  return outcome;
}

/** Drops refused and ended keys; the good ones are as few as the bots. */
function forgetRefused(): void {
  for (const [id, { outcome, until }] of kept) {
    if (!outcome.ok || until <= Date.now()) kept.delete(id);
  }
}

/** `until` is when the answer must be asked for again; none when Keycloak gave no answer. */
async function askKeycloak(
  clientId: string,
  secret: string,
  log: FastifyBaseLogger,
): Promise<{ outcome: Outcome; until?: number }> {
  const askedAt = Date.now();
  let token: string;
  try {
    token = await createClientCredentialsTokenSource({
      tokenUrl: `${keycloakConfig.internal_base_url}/realms/${keycloakConfig.realm}/protocol/openid-connect/token`,
      clientId,
      clientSecret: secret,
      timeoutMs: KEYCLOAK_TIMEOUT_MS,
    }).token();
  } catch (err) {
    // Keycloak answers 400 or 401 for a wrong secret and for a client that is turned off.
    if (err instanceof TokenSourceError && (err.status === 400 || err.status === 401)) {
      log.warn({ client_id: clientId }, 'voice_key_refused');
      return { outcome: { ok: false, reason: 'invalid' }, until: askedAt + REFUSED_KEPT_MS };
    }
    log.error({ err, client_id: clientId }, 'voice_key_check_unavailable');
    return { outcome: { ok: false, reason: 'unavailable' } };
  }
  const verified = await verifyVoiceToken(token);
  if (!verified.ok || verified.client_id !== clientId) {
    // Keycloak took the key, so a token that does not verify is a set-up fault here.
    log.error({ client_id: clientId, code: verified.ok ? 'CLIENT_MISMATCH' : verified.code }, 'voice_key_token_not_verified');
    return { outcome: { ok: false, reason: 'unavailable' } };
  }
  return { outcome: { ok: true, client_id: clientId }, until: Math.min(verified.exp * 1000, askedAt + KEPT_MS) };
}

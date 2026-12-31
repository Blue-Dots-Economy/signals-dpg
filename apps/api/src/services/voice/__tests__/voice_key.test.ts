import { createServer, type Server } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { FastifyRequest } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const cfg = {
  internal_base_url: '',
  realm: 'bluedots',
  issuer: 'http://keycloak.test/realms/bluedots',
  jwks_uri: '',
  voice_client_ids: ['voice-raya', 'voice-aidpg'],
  jwks_cache_max_age_ms: 600_000,
  clock_tolerance_seconds: 0,
};
const limit = { over: false };
vi.mock('@/config', () => ({ keycloakConfig: cfg }));
vi.mock('@/services/authz/voice_limits', () => ({ overKeyCheckLimit: vi.fn(async () => limit.over) }));
const { resetVoiceKeys, signInVoiceBot } = await import('../voice_key');

const SECRET = 's3cret';
/** What the stand-in Keycloak answers: a status, or the client its token names. */
const keycloak = { status: 200, azp: 'voice-raya', lifetimeSec: 300, asked: 0 };
let privateKey: CryptoKey;
let server: Server;

const tokenFor = (azp: string, lifetimeSec: number) =>
  new SignJWT({ azp, aud: 'signals-ui' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(cfg.issuer)
    .setSubject('service-account')
    .setExpirationTime(Math.floor(Date.now() / 1000) + lifetimeSec)
    .sign(privateKey);

const log = { warn: vi.fn(), error: vi.fn() };
const signIn = (headers: Record<string, string>) =>
  signInVoiceBot({ headers, ip: '10.0.0.1', log } as unknown as FastifyRequest);
const withKey = (key = `voice-raya.${SECRET}`) => signIn({ 'x-api-key': key });

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  server = createServer((req, res) => {
    const answer = (status: number, body: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.url?.endsWith('/certs')) return answer(200, { keys: [jwk] });
    let form = '';
    req.on('data', (chunk) => (form += chunk));
    req.on('end', async () => {
      keycloak.asked += 1;
      if (keycloak.status !== 200) return answer(keycloak.status, {});
      if (new URLSearchParams(form).get('client_secret') !== SECRET) return answer(401, { error: 'invalid_client' });
      return answer(200, { access_token: await tokenFor(keycloak.azp, keycloak.lifetimeSec) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  cfg.internal_base_url = `http://127.0.0.1:${address.port}`;
  cfg.jwks_uri = `${cfg.internal_base_url}/realms/bluedots/protocol/openid-connect/certs`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  resetVoiceKeys();
  Object.assign(keycloak, { status: 200, azp: 'voice-raya', lifetimeSec: 300, asked: 0 });
  limit.over = false;
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => vi.useRealTimers());
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('signInVoiceBot with a key', () => {
  it('asks Keycloak once for calls that arrive together, and keeps the answer', async () => {
    const results = await Promise.all([withKey(), withKey(), withKey()]);
    expect(results).toEqual(Array(3).fill({ ok: true, client_id: 'voice-raya' }));
    expect(await withKey()).toMatchObject({ ok: true });
    expect(keycloak.asked).toBe(1);
  });

  it('refuses a client turned off in Keycloak within five minutes, however long its token lasts', async () => {
    keycloak.lifetimeSec = 3600;
    await withKey();
    keycloak.status = 401;
    later(4 * 60_000);
    expect(await withKey()).toMatchObject({ ok: true });
    later(61_000);
    expect(await withKey()).toEqual({ ok: false, reason: 'invalid' });
  });

  it('goes on while Keycloak is down until the token ends, then is unavailable, and recovers', async () => {
    await withKey();
    keycloak.status = 503;
    expect(await withKey()).toMatchObject({ ok: true });
    later(5 * 60_000 + 1);
    expect(await withKey()).toEqual({ ok: false, reason: 'unavailable' });
    keycloak.status = 200;
    expect(await withKey()).toMatchObject({ ok: true });
  });

  it('remembers a wrong key for a short time', async () => {
    expect(await withKey('voice-raya.wrong')).toEqual({ ok: false, reason: 'invalid' });
    await withKey('voice-raya.wrong');
    expect(keycloak.asked).toBe(1);
    later(30_001);
    await withKey('voice-raya.wrong');
    expect(keycloak.asked).toBe(2);
  });

  it.each(['signals-api.s3cret', 'voice-raya', 'voice-rayas3cret', '', 'sk_signals_abc'])(
    'refuses %j without asking Keycloak',
    async (key) => {
      expect(await withKey(key)).toEqual({ ok: false, reason: 'invalid' });
      expect(keycloak.asked).toBe(0);
    },
  );

  it('refuses to ask for an address over its limit', async () => {
    limit.over = true;
    expect(await withKey()).toEqual({ ok: false, reason: 'limited' });
    expect(keycloak.asked).toBe(0);
  });

  it('never accepts a token naming another client', async () => {
    keycloak.azp = 'voice-aidpg';
    expect(await withKey()).toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('signInVoiceBot with a bearer token', () => {
  const bearer = (token: string) => signIn({ authorization: `Bearer ${token}` });

  it('takes a voice client token, and judges any other by its client, not its audience', async () => {
    expect(await bearer(await tokenFor('voice-aidpg', 60))).toEqual({ ok: true, client_id: 'voice-aidpg' });
    expect(await bearer(await tokenFor('aggregator-dpg', 60))).toEqual({ ok: false, reason: 'invalid' });
    expect(await bearer(await tokenFor('voice-aidpg', -60))).toEqual({ ok: false, reason: 'invalid' });
    expect(await bearer('not-a-token')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('does not fall back to it from a wrong key', async () => {
    const authorization = `Bearer ${await tokenFor('voice-raya', 60)}`;
    expect(await signIn({ 'x-api-key': 'wrong', authorization })).toEqual({ ok: false, reason: 'invalid' });
  });

  it('needs a key or a token', async () => {
    expect(await signIn({})).toEqual({ ok: false, reason: 'missing' });
  });
});

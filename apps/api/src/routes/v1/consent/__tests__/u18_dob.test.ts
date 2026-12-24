import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getAccountAge, setAccountAge, destroySession, mockApiConfig } = vi.hoisted(() => ({
  getAccountAge: vi.fn(),
  setAccountAge: vi.fn(),
  destroySession: vi.fn(),
  mockApiConfig: { served_domains: [{ network: 'blue_dot', domain: 'seeker' }], minor_sessions_enabled: false },
}));

vi.mock('@/config', () => ({ apiConfig: mockApiConfig }));
vi.mock('@api/plugins/auth/auth_middleware', () => ({ auth_middleware_if_enabled: async () => {} }));
vi.mock('@api/plugins/auth/resolve_browser_session', () => ({
  SESSION_COOKIE: 'sid',
  clearSessionCookie: (reply: { cleared?: boolean }) => {
    reply.cleared = true;
  },
}));
vi.mock('@/services/auth/browser_session', () => ({ destroySession: (...a: unknown[]) => destroySession(...a) }));
vi.mock('@/services/account_age', () => ({
  getAccountAge: (...a: unknown[]) => getAccountAge(...a),
  setAccountAge: (...a: unknown[]) => setAccountAge(...a),
}));

import { u18_dob_handler } from '../u18_dob';

interface FakeReply {
  statusCode: number;
  body: unknown;
  cleared?: boolean;
  code(c: number): FakeReply;
  send(b: unknown): FakeReply;
}

const makeReply = (): FakeReply => ({
  statusCode: 0,
  body: undefined,
  code(c) {
    this.statusCode = c;
    return this;
  },
  send(b) {
    this.body = b;
    return this;
  },
});

const log = { error: vi.fn() };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (age: number, cookies: Record<string, string> = { sid: 's1' }): Promise<FakeReply> => {
  const reply = makeReply();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await u18_dob_handler({ user: { id: 'u1' }, body: { network: 'blue_dot', age }, cookies, log } as any, reply as any);
  return reply;
};

describe('u18_dob_handler (#1095)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAccountAge.mockResolvedValue(null);
    mockApiConfig.minor_sessions_enabled = false;
  });

  it('answering 17 no longer ends the session', async () => {
    mockApiConfig.minor_sessions_enabled = true;
    const reply = await call(17);
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ isMinor: true });
    // Stored, so the kept stored-age check refuses this account from now on.
    expect(setAccountAge).toHaveBeenCalledWith('u1', 17);
    expect(destroySession).not.toHaveBeenCalled();
    expect(reply.cleared).toBeUndefined();
  });

  it('with minor sessions on, a stored minor age resent does not end the session either', async () => {
    mockApiConfig.minor_sessions_enabled = true;
    getAccountAge.mockResolvedValue(14);
    const reply = await call(14);
    expect(reply.body).toEqual({ isMinor: true });
    expect(destroySession).not.toHaveBeenCalled();
  });

  it('stores an adult age and keeps the session', async () => {
    const reply = await call(30);
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ isMinor: false });
    expect(setAccountAge).toHaveBeenCalledWith('u1', 30);
    expect(destroySession).not.toHaveBeenCalled();
    expect(reply.cleared).toBeUndefined();
  });

  it("stores a minor's age and ends the session", async () => {
    const reply = await call(14);
    expect(reply.statusCode).toBe(200);
    expect(reply.body).toEqual({ isMinor: true });
    expect(setAccountAge).toHaveBeenCalledWith('u1', 14);
    expect(destroySession).toHaveBeenCalledWith('s1');
    expect(reply.cleared).toBe(true);
  });

  it('ends the session for an already-stored minor age resent', async () => {
    getAccountAge.mockResolvedValue(14);
    const reply = await call(14);
    expect(reply.body).toEqual({ isMinor: true });
    expect(setAccountAge).not.toHaveBeenCalled();
    expect(destroySession).toHaveBeenCalledWith('s1');
    expect(reply.cleared).toBe(true);
  });

  it('a caller without a browser session (API key, Bearer) has nothing to end', async () => {
    const reply = await call(14, {});
    expect(reply.body).toEqual({ isMinor: true });
    expect(destroySession).not.toHaveBeenCalled();
    expect(reply.cleared).toBeUndefined();
  });

  it('409 DOB_ALREADY_SET for a different age', async () => {
    getAccountAge.mockResolvedValue(30);
    const reply = await call(14);
    expect(reply.statusCode).toBe(409);
    expect(destroySession).not.toHaveBeenCalled();
  });
});

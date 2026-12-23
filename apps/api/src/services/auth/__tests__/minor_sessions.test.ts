import { describe, it, expect, vi } from 'vitest';

const apiConfig = { minor_sessions_enabled: false };
vi.mock('@/config', () => ({ apiConfig }));

const { minorSessionsGate } = await import('../minor_sessions.js');

describe('minorSessionsGate', () => {
  it('refuses while MINOR_SESSIONS_ENABLED is off', () => {
    apiConfig.minor_sessions_enabled = false;
    expect(minorSessionsGate()).toEqual({
      ok: false,
      code: 'MINOR_SESSIONS_DISABLED',
      message: expect.any(String),
    });
  });

  it('passes once it is on', () => {
    apiConfig.minor_sessions_enabled = true;
    expect(minorSessionsGate()).toEqual({ ok: true });
  });
});

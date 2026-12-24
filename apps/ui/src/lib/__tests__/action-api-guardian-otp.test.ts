import { describe, it, expect, vi } from 'vitest';
import { guardianOtpErrorOf, type GuardianOtpErrorCode } from '../action-api';

describe('action-api guardian_otp threading', () => {
  const performActionPayload = {
    action_type: 'apply',
    source_item: {
      item_network: 'blue_dot',
      item_domain: 'student',
      item_type: 'profile_1.0',
      item_id: 'src-1',
    },
    target_item: {
      item_network: 'blue_dot',
      item_domain: 'employer',
      item_type: 'job_1.0',
      item_id: 'tgt-1',
      item_instance_url: 'https://instance.example.com',
    },
    requirements_snapshot: {},
  };

  it('performAction omits guardian_otp from the payload when not provided', async () => {
    vi.resetModules();
    const post = vi.fn().mockResolvedValue({
      data: { results: [{ index: 0, status: 'success', action_id: 'a1' }], summary: { total: 1, succeeded: 1, failed: 0 } },
    });
    vi.doMock('../api-client', () => ({ createApiClient: () => ({ post }) }));
    const { performAction } = await import('../action-api');

    await performAction(performActionPayload);

    // One action: a single-object body (not an array).
    expect(post).toHaveBeenCalledWith('/api/v1/actions', performActionPayload);
    const sentBody = post.mock.calls[0][1];
    expect(sentBody).not.toHaveProperty('guardian_otp');
  });

  it('performAction includes guardian_otp in the payload when guardianOtp is passed', async () => {
    vi.resetModules();
    const post = vi.fn().mockResolvedValue({
      data: { results: [{ index: 0, status: 'success', action_id: 'a1' }], summary: { total: 1, succeeded: 1, failed: 0 } },
    });
    vi.doMock('../api-client', () => ({ createApiClient: () => ({ post }) }));
    const { performAction } = await import('../action-api');

    await performAction(performActionPayload, undefined, '123456');

    expect(post).toHaveBeenCalledWith('/api/v1/actions', {
      ...performActionPayload,
      guardian_otp: '123456',
    });
  });

  it('updateActionStatus includes guardian_otp only when guardianOtp is passed', async () => {
    vi.resetModules();
    const post = vi.fn().mockResolvedValue({
      data: { results: [{ index: 0, status: 'success', action_id: 'a1' }], summary: { total: 1, succeeded: 1, failed: 0 } },
    });
    vi.doMock('../api-client', () => ({ createApiClient: () => ({ post }) }));
    const { updateActionStatus } = await import('../action-api');

    const payload = { action_id: 'a1', action_status: 'accepted' };
    await updateActionStatus(payload);
    expect(post).toHaveBeenCalledWith('/api/v1/actions/a1/status', { action_status: 'accepted' });

    await updateActionStatus(payload, '654321');
    expect(post).toHaveBeenCalledWith('/api/v1/actions/a1/status', {
      action_status: 'accepted',
      guardian_otp: '654321',
    });
  });

  it('performActionsBulk applies guardian_otp to every payload only when passed', async () => {
    vi.resetModules();
    const post = vi.fn().mockResolvedValue({
      data: {
        results: [
          { index: 0, status: 'success', action_id: 'a1' },
          { index: 1, status: 'success', action_id: 'a2' },
        ],
        summary: { total: 2, succeeded: 2, failed: 0 },
      },
    });
    vi.doMock('../api-client', () => ({ createApiClient: () => ({ post }) }));
    const { performActionsBulk } = await import('../action-api');

    const payloads = [performActionPayload, { ...performActionPayload, action_type: 'connect' }];
    await performActionsBulk(payloads);
    // A batch is an array body on the same route.
    expect(post).toHaveBeenCalledWith('/api/v1/actions', payloads);

    await performActionsBulk(payloads, undefined, 'abcdef');
    expect(post).toHaveBeenCalledWith(
      '/api/v1/actions',
      payloads.map((p) => ({ ...p, guardian_otp: 'abcdef' })),
    );
  });
});

describe('guardianOtpErrorOf', () => {
  const codes: GuardianOtpErrorCode[] = [
    'GUARDIAN_OTP_REQUIRED',
    'GUARDIAN_OTP_INVALID',
    'GUARDIAN_OTP_THROTTLED',
    'GUARDIAN_OTP_RATE_LIMITED',
    'OTP_PROVIDER_UNAVAILABLE',
  ];

  it.each(codes)('classifies %s from a bulk result entry', (code) => {
    expect(guardianOtpErrorOf({ error: code })).toBe(code);
  });

  it('returns null for an unrelated error code', () => {
    expect(guardianOtpErrorOf({ error: 'ACTION_NOT_FOUND' })).toBeNull();
  });

  it('returns null for a success entry with no error field', () => {
    expect(guardianOtpErrorOf({})).toBeNull();
  });

  it('returns null for undefined/null entries', () => {
    expect(guardianOtpErrorOf(undefined)).toBeNull();
    expect(guardianOtpErrorOf(null)).toBeNull();
  });
});

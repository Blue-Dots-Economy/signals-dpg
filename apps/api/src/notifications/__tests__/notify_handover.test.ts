import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GUARDIAN_HANDOVER, NotifyTransportError, type NotifyEvent, type NotifyResult } from '@dpg/notification';

/** The guardian's notice that a child's profiles moved to the young adult (#1110). Never throws. */

const ACCEPTED: NotifyResult = { ok: true, status: 202, body: { notification_event_id: 'ne-1', correlation_id: 'c-1' } };
const send = vi.fn(async (_event: NotifyEvent): Promise<NotifyResult> => ACCEPTED);
let clientConfigured = true;
const mockInstance: { INSTANCE_NAME: string | undefined } = { INSTANCE_NAME: 'Blue Dots' };

vi.mock('@/utils/notificationClient', () => ({
  getNotificationClient: () => (clientConfigured ? { send } : undefined),
}));
vi.mock('@/config', () => ({ instance: mockInstance }));

const { notifyGuardianOfHandover, handoverIdempotencyKey } = await import('../notify_handover.js');

const notice = (guardian: { email: string | null; phone: string | null; phoneVerified: boolean }) => ({
  identityId: 'id-1',
  childName: 'Asha',
  domain: 'seeker',
  profileCount: 2,
  guardian,
});
const BOTH = { email: 'g@example.org', phone: '+911234567890', phoneVerified: true };
const sent = (): NotifyEvent => {
  const call = send.mock.calls[0];
  if (!call) throw new Error('nothing sent');
  return call[0];
};

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async () => ACCEPTED);
  clientConfigured = true;
  mockInstance.INSTANCE_NAME = 'Blue Dots';
});

describe('notifyGuardianOfHandover', () => {
  it('sends one event to the guardian with the child name and count, keyed per child row', async () => {
    const log = { error: vi.fn() };
    expect(await notifyGuardianOfHandover(notice(BOTH), log)).toBe(true);

    expect(sent()).toEqual({
      event_type: GUARDIAN_HANDOVER,
      domain: 'seeker',
      to: { email: 'g@example.org', phone: '+911234567890' },
      variables: { childName: 'Asha', profileCount: 2, teamName: 'Blue Dots' },
      priority: 'normal',
      idempotency_key: handoverIdempotencyKey('id-1'),
    });
    expect(log.error).not.toHaveBeenCalled();
  });

  it('leaves out an unverified phone, and an unknown child name is empty', async () => {
    mockInstance.INSTANCE_NAME = undefined;
    await notifyGuardianOfHandover({ ...notice({ ...BOTH, phoneVerified: false }), childName: null }, { error: vi.fn() });

    expect(sent().to).toEqual({ email: 'g@example.org' });
    expect(sent().variables).toMatchObject({ childName: '', teamName: 'DPG' });
  });

  it('sends to a verified phone alone', async () => {
    await notifyGuardianOfHandover(notice({ email: null, phone: '+911234567890', phoneVerified: true }), { error: vi.fn() });
    expect(sent().to).toEqual({ phone: '+911234567890' });
  });

  it('sends nothing without a reachable contact or a client', async () => {
    expect(await notifyGuardianOfHandover(notice({ email: null, phone: '+911', phoneVerified: false }), { error: vi.fn() })).toBe(false);
    clientConfigured = false;
    expect(await notifyGuardianOfHandover(notice(BOTH), { error: vi.fn() })).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('logs a refusal or a transport failure and returns false', async () => {
    const log = { error: vi.fn() };
    send.mockResolvedValueOnce({ ok: false, status: 422, error: 'no_policy', kind: 'configuration' });
    expect(await notifyGuardianOfHandover(notice(BOTH), log)).toBe(false);
    send.mockRejectedValueOnce(new NotifyTransportError('down'));
    expect(await notifyGuardianOfHandover(notice(BOTH), log)).toBe(false);
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  it('never throws on an unexpected error', async () => {
    const log = { error: vi.fn() };
    send.mockRejectedValueOnce(new Error('defect'));
    expect(await notifyGuardianOfHandover(notice(BOTH), log)).toBe(false);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ event_type: GUARDIAN_HANDOVER }), expect.any(String));
  });
});

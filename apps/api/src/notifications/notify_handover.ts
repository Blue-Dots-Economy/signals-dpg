/**
 * Tells the guardian that a child's profiles moved to the young adult's own
 * account at 18 (#1110): one `guardian.profiles_handed_over` event to the
 * guardian's contact points. Best effort: the handover is already committed.
 */
import { GUARDIAN_HANDOVER, type NotifyEvent } from '@dpg/notification';
import { instance } from '@/config';
import { getNotificationClient } from '@/utils/notificationClient';
import { sendBestEffort } from './send_event';

export interface HandoverNotice {
  /** The child row that was handed over: one notice per row, whatever the retries. */
  identityId: string;
  /** The young adult's name as the guardian entered it; null when the row had none. */
  childName: string | null;
  /** The domain of the profiles (the first one's when they differ). */
  domain: string | null;
  profileCount: number;
  guardian: { email: string | null; phone: string | null; phoneVerified: boolean };
}

type HandoverLog = { error: (obj: unknown, msg?: string) => void };

export function handoverIdempotencyKey(identityId: string): string {
  return `guardian-handover:${identityId}`;
}

export async function notifyGuardianOfHandover(notice: HandoverNotice, log: HandoverLog): Promise<boolean> {
  const nc = getNotificationClient();
  if (!nc) return false;
  const email = notice.guardian.email || undefined;
  // An unverified phone is not the guardian's proven contact.
  const phone = notice.guardian.phoneVerified ? notice.guardian.phone || undefined : undefined;
  if (!email && !phone) return false;

  const teamName = instance.INSTANCE_NAME || 'DPG';
  const event: NotifyEvent = {
    event_type: GUARDIAN_HANDOVER,
    domain: notice.domain,
    to: { ...(email ? { email } : {}), ...(phone ? { phone } : {}) },
    variables: {
      childName: notice.childName ?? '',
      profileCount: notice.profileCount,
      teamName,
    },
    priority: 'normal',
    idempotency_key: handoverIdempotencyKey(notice.identityId),
  };
  try {
    return await sendBestEffort(
      (e) => nc.send(e),
      event,
      (message, meta) => log.error(meta, `handover notice: ${message}`),
    );
  } catch (err) {
    log.error({ err, event_type: GUARDIAN_HANDOVER }, 'handover notice: send failed');
    return false;
  }
}

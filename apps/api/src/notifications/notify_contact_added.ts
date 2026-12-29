/**
 * Tells each person newly named on a profile (signals-dpg#1208) that they may
 * sign in and work with it: one `profile.contact_added` event per new link, to
 * the linked contact's own phone and email, which are what the person can sign
 * in with (the profile may name another one). Best effort, after the write commits.
 * A profile with a `subject_birth_year` or a retired one sends nothing, since
 * named contacts get no access to it.
 */
import type { FastifyBaseLogger } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { items } from '@dpg/database';
import { PROFILE_CONTACT_ADDED } from '@dpg/notification';
import { db } from '@api/db/postgres/drizzle_config';
import { readContactValues } from '@/services/accounts/account_store';
import type { AddedContactLink } from '@/services/items/profile_contacts';
import { resolveNotifierConfig } from './notify_actions';
import { sendBestEffort } from './send_event';

export interface ContactAddedNotice {
  itemId: string;
  network: string;
  domain: string;
  contacts: readonly AddedContactLink[];
}

export function contactAddedIdempotencyKey(linkId: string): string {
  return `profile-contact-added:${linkId}`;
}

async function reachable(notice: ContactAddedNotice): Promise<boolean> {
  const [row] = await db
    .select({ birthYear: items.subject_birth_year, status: items.lifecycle_status })
    .from(items)
    .where(
      and(
        eq(items.item_network, notice.network),
        eq(items.item_domain, notice.domain),
        eq(items.item_id, notice.itemId),
      ),
    )
    .limit(1);
  return row?.birthYear === null && row.status !== 'retired';
}

export async function notifyContactsAdded(notice: ContactAddedNotice, log: FastifyBaseLogger): Promise<void> {
  if (notice.contacts.length === 0) return;
  try {
    const config = resolveNotifierConfig();
    if (!config) return;
    if (!(await reachable(notice))) return;
    const ctaUrl = config.resolveCtaUrl(notice.domain);
    if (!ctaUrl) {
      log.warn({ event_type: PROFILE_CONTACT_ADDED, domain: notice.domain }, 'contact-added notice skipped: no CTA url');
      return;
    }
    for (const link of notice.contacts) {
      const stored = await readContactValues(link.contactId);
      const phone = stored?.phone;
      const email = stored?.email;
      if (!phone && !email) continue;
      await sendBestEffort(
        config.send,
        {
          event_type: PROFILE_CONTACT_ADDED,
          domain: notice.domain,
          to: { ...(email ? { email } : {}), ...(phone ? { phone } : {}) },
          variables: { roleName: link.role.replaceAll('_', ' '), ctaUrl, teamName: config.teamName },
          priority: 'normal',
          idempotency_key: contactAddedIdempotencyKey(link.linkId),
        },
        (message, meta) => log.warn(meta, `contact-added notice: ${message}`),
        { item_id: notice.itemId, role: link.role },
      );
    }
  } catch (err) {
    log.warn({ err, event_type: PROFILE_CONTACT_ADDED }, 'contact-added notice failed');
  }
}

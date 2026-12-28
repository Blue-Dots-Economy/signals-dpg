import type { FastifyBaseLogger } from 'fastify';
import type { ContactAddedNotice } from './notify_contact_added';

/**
 * Fire-and-forget entry for the write paths: tells the people newly named on
 * a profile, after the write committed. Lazy-imported, as the other notices
 * are, to keep the notification chain off the routes' static graph.
 */
export function notifyAddedContacts(notice: ContactAddedNotice, log: FastifyBaseLogger): void {
  if (notice.contacts.length === 0) return;
  void import('./notify_contact_added')
    .then(({ notifyContactsAdded }) => notifyContactsAdded(notice, log))
    .catch((err) => log.warn({ err }, 'contact-added notify failed'));
}

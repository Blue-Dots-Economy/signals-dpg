import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

const state = vi.hoisted(() => ({
  row: { birthYear: null as number | null, status: 'live' } as { birthYear: number | null; status: string } | undefined,
  configured: true,
  contacts: new Map<string, { phone: string | null; email: string | null }>(),
}));
const send = vi.fn(async () => ({ ok: true as const }));

vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => (state.row ? [state.row] : []) }) }) }) },
}));
vi.mock('@/services/accounts/account_store', () => ({
  readContactValues: async (id: string) => state.contacts.get(id) ?? null,
}));
vi.mock('../notify_actions', () => ({
  resolveNotifierConfig: () =>
    state.configured ? { send, resolveCtaUrl: () => 'https://app.example/items', teamName: 'Team' } : null,
}));

const { notifyContactsAdded } = await import('../notify_contact_added');

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as unknown as FastifyBaseLogger;
const notice = {
  itemId: 'itm-1',
  network: 'blue_dot',
  domain: 'provider',
  contacts: [
    { role: 'hiring_manager', phone: '+919876543210', contactId: 'c-1', linkId: 'link-1' },
    { role: 'contact_person', email: 'hm@example.com', contactId: 'c-2', linkId: 'link-2' },
  ],
};

beforeEach(() => {
  send.mockClear();
  state.row = { birthYear: null, status: 'live' };
  state.configured = true;
  state.contacts = new Map([
    ['c-1', { phone: '+919876543210', email: null }],
    ['c-2', { phone: null, email: 'hm@example.com' }],
  ]);
});

describe('notifyContactsAdded', () => {
  it('sends one profile.contact_added event per new link, keyed by the link', async () => {
    await notifyContactsAdded(notice, log);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith({
      event_type: 'profile.contact_added',
      domain: 'provider',
      to: { phone: '+919876543210' },
      variables: { roleName: 'hiring manager', ctaUrl: 'https://app.example/items', teamName: 'Team' },
      priority: 'normal',
      idempotency_key: 'profile-contact-added:link-1',
    });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: { email: 'hm@example.com' } }));
  });

  it('sends to what the linked contact signs in with, not another value the profile names', async () => {
    state.contacts.set('c-2', { phone: null, email: 'account@example.com' });
    await notifyContactsAdded({ ...notice, contacts: [notice.contacts[1]] }, log);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: { email: 'account@example.com' } }));
  });

  it('sends nothing for a contact that is gone', async () => {
    state.contacts.clear();
    await notifyContactsAdded(notice, log);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing for a minor profile, a retired one, or a missing one', async () => {
    state.row = { birthYear: 2012, status: 'live' };
    await notifyContactsAdded(notice, log);
    state.row = { birthYear: null, status: 'retired' };
    await notifyContactsAdded(notice, log);
    state.row = undefined;
    await notifyContactsAdded(notice, log);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing when notifications are not configured', async () => {
    state.configured = false;
    await notifyContactsAdded(notice, log);
    expect(send).not.toHaveBeenCalled();
  });

  it('never throws when the send fails', async () => {
    send.mockRejectedValueOnce(new Error('boom'));
    await expect(notifyContactsAdded(notice, log)).resolves.toBeUndefined();
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The Adapter path of update-status on the two sides (R2.5 E3), with the
 * stores mocked: A applying the holding exchange's status to a copy row, and B
 * storing the requesting exchange's contact. Contact at rest and the apply
 * itself run against Postgres in the integration tests.
 */

const { m } = vi.hoisted(() => ({
  m: {
    apply: vi.fn(),
    interaction: vi.fn(),
    itemContact: vi.fn(),
    attach: vi.fn(),
    insertEvent: vi.fn(async () => ({ event_id: 'evt' }) as { event_id: string } | null),
    notify: vi.fn(async () => undefined),
    partition: vi.fn(async () => undefined),
  },
}));

vi.mock('@/config', () => ({ getCurrentApiBaseUrl: () => 'http://a.local' }));
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: { transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb({ tx: true })) },
}));
vi.mock('@dpg/database', () => ({ ensureActionEventPartition: m.partition }));
vi.mock('@/services/actions/exchange_copy', () => ({
  EXCHANGE_FAILED_STATUS: 'failed',
  applyExchangeAnswer: m.apply,
}));
vi.mock('@/services/actions/exchange_peer', () => ({ copyRowInteraction: m.interaction }));
vi.mock('@/services/actions/exchange_contact', () => ({
  itemContact: m.itemContact,
  attachContactToEvent: m.attach,
  sealContact: (contact: unknown) => `sealed:${JSON.stringify(contact)}`,
}));
vi.mock('@/utils/action_event_runtime', () => ({
  insertActionEvent: m.insertEvent,
  buildActionEventPayload: vi.fn((input: { action_status: string }) => ({ status: input.action_status })),
}));
vi.mock('@/notifications/notify_actions', () => ({ dispatchActionNotifications: m.notify }));

import { applyPeerStatus, ownerContactFor, ownerResponseBlock, storeRequesterContact } from '../exchange_status';

const log = { warn: vi.fn(), error: vi.fn() };
const asLog = log as never;

const COPY_ROW = {
  action_id: '33333333-3333-4333-8333-333333333333',
  action_type: 'apply',
  action_status: 'created',
  update_count: 0,
  remarks: null,
  partition_network: 'exchange-b.local',
  source_item_network: 'blue_dot',
  source_item_domain: 'seeker',
  source_item_type: 'profile_1.0',
  source_item_id: '11111111-1111-4111-8111-111111111111',
  source_item_instance_url: 'http://a.local',
  source_item_owner: 'usr_a',
  target_item_network: 'exchange-b.local',
  target_item_domain: 'provider',
  target_item_type: 'job_1.0',
  target_item_id: '22222222-2222-4222-8222-222222222222',
  target_item_instance_url: 'http://b.local',
  target_item_owner: 'system',
  requirements_snapshot: {},
};
const ROW = COPY_ROW as never;
const ASHA = { name: 'Asha', email: 'asha@example.org' };
const RAVI = { name: 'Ravi', phone: '+911234567890' };

const INTERACTION = {
  event_schema: {},
  reveals_pii_on_status: ['accepted'],
  metric_categories: { cancel: ['cancelled'] },
};

function answers(status: string, updateCount: number) {
  m.apply.mockResolvedValue({
    action_id: COPY_ROW.action_id,
    action_type: 'apply',
    action_status: status,
    update_count: updateCount,
  });
}

describe('applyPeerStatus (A applies the holding exchange\'s status)', () => {
  beforeEach(() => {
    Object.values(m).forEach((fn) => fn.mockClear());
    m.interaction.mockReset().mockResolvedValue(INTERACTION);
    m.itemContact.mockReset().mockResolvedValue(RAVI);
    m.insertEvent.mockReset().mockResolvedValue({ event_id: 'evt' });
  });

  it('on a reveal status: applies it, stores the holding exchange\'s contact sealed on the status event, emails the acting user', async () => {
    answers('accepted', 1);
    const entry = await applyPeerStatus(ROW, 'exchange-b.local', { status: 'accepted', updateCount: 1, contact: ASHA }, asLog);

    expect(m.apply).toHaveBeenCalledWith(
      ROW,
      { actionStatus: 'accepted', updateCount: 1, errorCode: undefined, remarks: undefined },
      { tx: true },
    );
    expect(m.insertEvent).toHaveBeenCalledWith(
      { tx: true },
      expect.objectContaining({
        action_status: 'accepted',
        update_count: 1,
        event_payload: { status: 'accepted', exchange_contact: `sealed:${JSON.stringify(ASHA)}` },
      }),
    );
    expect(m.notify).toHaveBeenCalledTimes(1);
    expect(m.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        lifecycle: 'status',
        status: 'accepted',
        source: expect.objectContaining({ ownerUserId: 'usr_a' }),
        target: expect.objectContaining({ ownerUserId: null }),
      }),
      log,
    );
    expect(entry).toMatchObject({ action_status: 'accepted', update_count: 1 });
    // The event may be filed under either side's network, so both partitions exist.
    expect(m.partition).toHaveBeenCalledWith(expect.anything(), COPY_ROW.source_item_network, COPY_ROW.action_type);
    expect(m.partition).toHaveBeenCalledWith(expect.anything(), COPY_ROW.target_item_network, COPY_ROW.action_type);
  });

  it('on the first reveal returns the acting user\'s own contact for the Adapter to send on', async () => {
    answers('accepted', 1);
    const entry = await applyPeerStatus(ROW, 'exchange-b.local', { status: 'accepted', updateCount: 1, contact: ASHA }, asLog);

    expect(m.itemContact).toHaveBeenCalledWith(
      expect.objectContaining({ item_id: COPY_ROW.source_item_id, item_network: 'blue_dot' }),
      log,
    );
    expect(entry.exchange).toEqual({
      peer: 'exchange-b.local',
      kind: 'contact',
      action_id: COPY_ROW.action_id,
      contact: RAVI,
    });
  });

  it('does not return the acting user\'s contact again for a later reveal status', async () => {
    const revealed = { ...COPY_ROW, action_status: 'accepted', update_count: 1 } as never;
    m.interaction.mockResolvedValue({ ...INTERACTION, reveals_pii_on_status: ['accepted', 'completed'] });
    answers('completed', 2);
    const entry = await applyPeerStatus(revealed, 'exchange-b.local', { status: 'completed', updateCount: 2 }, asLog);
    expect(entry.exchange).toBeUndefined();
    expect(m.itemContact).not.toHaveBeenCalled();
  });

  it('on a status that does not reveal: no contact stored even if one is sent, an email, no contact returned', async () => {
    answers('viewed', 1);
    const entry = await applyPeerStatus(ROW, 'exchange-b.local', { status: 'viewed', updateCount: 1, contact: ASHA }, asLog);
    expect(m.insertEvent).toHaveBeenCalledWith(
      { tx: true },
      expect.objectContaining({ event_payload: { status: 'viewed' } }),
    );
    expect(m.notify).toHaveBeenCalledTimes(1);
    expect(entry.exchange).toBeUndefined();
  });

  it('does not email the acting user for a cancellation', async () => {
    answers('cancelled', 1);
    await applyPeerStatus(ROW, 'exchange-b.local', { status: 'cancelled', updateCount: 1 }, asLog);
    expect(m.insertEvent).toHaveBeenCalled();
    expect(m.notify).not.toHaveBeenCalled();
  });

  it('ignores an older or repeated status: no event, no email, nothing returned for the Adapter', async () => {
    m.apply.mockResolvedValue({
      action_id: COPY_ROW.action_id,
      action_type: 'apply',
      action_status: 'created',
      update_count: 0,
    });
    const entry = await applyPeerStatus(ROW, 'exchange-b.local', { status: 'accepted', updateCount: 0, contact: ASHA }, asLog);
    expect(m.insertEvent).not.toHaveBeenCalled();
    expect(m.notify).not.toHaveBeenCalled();
    expect(entry).toMatchObject({ action_status: 'created', update_count: 0 });
    expect(entry.exchange).toBeUndefined();
  });

  it('stores a refusal without an event or an email', async () => {
    answers('failed', 0);
    await applyPeerStatus(
      { ...COPY_ROW, action_status: 'requested' } as never,
      'exchange-b.local',
      { status: 'failed', updateCount: 0, errorCode: 'ITEM_NOT_AVAILABLE' },
      asLog,
    );
    expect(m.interaction).not.toHaveBeenCalled();
    expect(m.insertEvent).not.toHaveBeenCalled();
    expect(m.notify).not.toHaveBeenCalled();
  });

  it('applies the status without contact or email when the interaction cannot be resolved', async () => {
    m.interaction.mockRejectedValue(new Error('no interaction'));
    answers('accepted', 1);
    const entry = await applyPeerStatus(ROW, 'exchange-b.local', { status: 'accepted', updateCount: 1, contact: ASHA }, asLog);
    expect(log.warn).toHaveBeenCalled();
    expect(m.insertEvent).toHaveBeenCalledWith(
      { tx: true },
      expect.objectContaining({ event_payload: { status: 'accepted' } }),
    );
    expect(entry).toMatchObject({ action_status: 'accepted' });
    expect(entry.exchange).toBeUndefined();
  });

  it('does not email again when the event already exists', async () => {
    m.insertEvent.mockResolvedValue(null);
    answers('viewed', 1);
    await applyPeerStatus(ROW, 'exchange-b.local', { status: 'viewed', updateCount: 1 }, asLog);
    expect(m.notify).not.toHaveBeenCalled();
  });
});

describe('storeRequesterContact (B stores the requesting exchange\'s contact)', () => {
  const B_ROW = { ...COPY_ROW, action_status: 'accepted', update_count: 1, partition_network: 'blue_dot', target_item_network: 'blue_dot' };

  beforeEach(() => {
    Object.values(m).forEach((fn) => fn.mockClear());
    m.attach.mockReset().mockResolvedValue(true);
  });

  it('adds the contact to the current status event, leaving status and update count as they are', async () => {
    const entry = await storeRequesterContact(B_ROW as never, INTERACTION as never, ASHA);
    expect(m.attach).toHaveBeenCalledWith(B_ROW, 'http://a.local', ASHA);
    expect(m.insertEvent).not.toHaveBeenCalled();
    expect(entry).toEqual({
      action_id: COPY_ROW.action_id,
      action_type: 'apply',
      action_status: 'accepted',
      update_count: 1,
    });
  });

  it('refuses CONTACT_NOT_REVEALED unless the request\'s status reveals', async () => {
    await expect(
      storeRequesterContact({ ...B_ROW, action_status: 'rejected' } as never, INTERACTION as never, ASHA),
    ).rejects.toMatchObject({ errorCode: 'CONTACT_NOT_REVEALED' });
    expect(m.attach).not.toHaveBeenCalled();
  });

  it('records a status event carrying the contact when none exists yet', async () => {
    m.attach.mockResolvedValue(false);
    await storeRequesterContact(B_ROW as never, INTERACTION as never, ASHA);
    expect(m.insertEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action_status: 'accepted',
        update_count: 1,
        event_payload: { status: 'accepted', exchange_contact: `sealed:${JSON.stringify(ASHA)}` },
      }),
    );
  });
});

describe('the record owner\'s answer for the Adapter (C114)', () => {
  it('reads the owner\'s contact only for a status that reveals', async () => {
    m.itemContact.mockReset().mockResolvedValue(ASHA);
    const row = { ...COPY_ROW, target_item_network: 'blue_dot' } as never;
    expect(await ownerContactFor(row, INTERACTION as never, 'accepted', asLog)).toEqual(ASHA);
    expect(m.itemContact).toHaveBeenCalledWith(
      expect.objectContaining({ item_id: COPY_ROW.target_item_id, item_network: 'blue_dot' }),
      log,
    );
    m.itemContact.mockClear();
    expect(await ownerContactFor(row, INTERACTION as never, 'rejected', asLog)).toBeNull();
    expect(m.itemContact).not.toHaveBeenCalled();
  });

  it('builds the status block, with contact only when there is one', () => {
    const updated = { action_id: 'a1', action_status: 'accepted', update_count: 1 };
    expect(ownerResponseBlock(updated, 'exchange-a.local', ASHA)).toEqual({
      peer: 'exchange-a.local',
      kind: 'status',
      action_id: 'a1',
      action_status: 'accepted',
      update_count: 1,
      contact: ASHA,
    });
    expect(ownerResponseBlock(updated, 'exchange-a.local', null)).not.toHaveProperty('contact');
  });
});

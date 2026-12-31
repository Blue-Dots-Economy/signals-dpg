import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

/**
 * GET /:action_id/contact-details for an action whose other side is on another
 * exchange (R2.5 E4): served from the contact stored on the action's status
 * event, only on a reveal status and a live viewer profile, audited as a local
 * reveal; refused before the reveal; the 501 stays for other cross-instance rows.
 */

const ACTION_ID = '33333333-3333-4333-8333-333333333333';
const MINE = '11111111-1111-4111-8111-111111111111';
const THEIRS = '22222222-2222-4222-8222-222222222222';

const { state, peerOf, copyInteraction, stored, audit, snapshot, reveals, copies } = vi.hoisted(() => ({
  state: { row: {} as Record<string, unknown> },
  peerOf: vi.fn<(row: unknown) => Promise<string | null>>(),
  copyInteraction: vi.fn(),
  stored: vi.fn(),
  audit: vi.fn(async () => undefined),
  snapshot: vi.fn<() => Promise<{ lifecycle_status: string } | null>>(async () => ({ lifecycle_status: 'live' })),
  reveals: vi.fn(() => ['accepted'] as string[]),
  // This exchange's copies of other exchanges' records; none by default.
  copies: vi.fn(async (_filters: Record<string, unknown>): Promise<{ items: Record<string, unknown>[] }> => ({
    items: [],
  })),
}));

vi.mock('@/services/actions/exchange_peer', () => ({
  exchangePeerOf: peerOf,
  copyRowInteraction: copyInteraction,
}));
vi.mock('@/services/actions/exchange_contact', () => ({ storedContact: stored }));
vi.mock('@/services/actions/exchange_lookup', () => ({
  storedActionLookup: () => ({ foreignNetworksAsLocal: true }),
}));
vi.mock('@/utils/action_event_runtime', () => ({ fetchLocalItemSnapshot: snapshot }));
vi.mock('@/utils/item_fetch_runtime', () => ({ fetchLocalItems: copies }));
vi.mock('@/network_configs', () => ({
  getNetworkConfigById: vi.fn(async () => ({
    id: 'blue_dot',
    domains: [{ id: 'provider', contact_fields: { name: 'employer', email: 'hrEmail' } }],
  })),
}));
vi.mock('@dpg/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dpg/schemas')>()),
  getInteractionPiiRevealStatuses: reveals,
}));
vi.mock('@/config', () => ({
  getCurrentApiBaseUrl: () => 'http://a.local',
  signalsSearchConfig: { exchange_network_id: 'blue_dot' },
  databasesConfig: { pg_url: 'postgres://test/test', redis_url: 'redis://test' },
}));
vi.mock('@api/plugins/auth/auth_middleware', () => ({
  auth_middleware_if_enabled: vi.fn(async () => {}),
  auth_middleware: vi.fn(async () => {}),
}));
vi.mock('@api/db/postgres/drizzle_config', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [state.row]) })) })),
    })),
    insert: vi.fn(() => ({ values: audit })),
  },
}));

import { get_action_contact_details } from '../get_action_contact_details.js';

const COPY_ROW = {
  action_id: ACTION_ID,
  action_type: 'apply',
  action_status: 'accepted',
  partition_network: 'exchange-b.local',
  source_item_network: 'blue_dot',
  source_item_domain: 'seeker',
  source_item_type: 'profile_1.0',
  source_item_id: MINE,
  source_item_instance_url: 'http://a.local',
  source_item_owner: 'usr_a',
  target_item_network: 'exchange-b.local',
  target_item_domain: 'provider',
  target_item_type: 'job_1.0',
  target_item_id: THEIRS,
  target_item_instance_url: 'http://b.local',
  target_item_owner: 'system',
};
const REQUEST_ROW = {
  ...COPY_ROW,
  partition_network: 'blue_dot',
  source_item_network: 'exchange-a.local',
  source_item_instance_url: 'http://a.remote',
  source_item_owner: 'ref_abc',
  source_item_id: THEIRS,
  target_item_network: 'blue_dot',
  target_item_instance_url: 'http://a.local',
  target_item_owner: 'usr_b',
  target_item_id: MINE,
};

const get = (user: string) => {
  const app: FastifyInstance = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('preHandler', async (req) => {
    (req as unknown as { user: { id: string } }).user = { id: user };
  });
  app.register(get_action_contact_details);
  return app.inject({ method: 'GET', url: `/${ACTION_ID}/contact-details` });
};

const CONTACT = { name: 'Asha', email: 'asha@example.org', phone: '+911234567890' };

describe('contact-details on an exchange row', () => {
  beforeEach(() => {
    state.row = { ...COPY_ROW };
    peerOf.mockReset().mockResolvedValue('exchange-b.local');
    copyInteraction.mockReset().mockResolvedValue({ reveals_pii_on_status: ['accepted'] });
    reveals.mockReset().mockReturnValue(['accepted']);
    stored.mockReset().mockResolvedValue(CONTACT);
    audit.mockClear();
    snapshot.mockReset().mockResolvedValue({ lifecycle_status: 'live' });
    copies.mockReset().mockResolvedValue({ items: [] });
  });

  it('serves the stored contact to the acting user on a reveal status, and audits it', async () => {
    const res = await get('usr_a');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      action_id: ACTION_ID,
      action_status: 'accepted',
      revealed: true,
      exchange: 'exchange-b.local',
      other_actor: { contact: CONTACT },
    });
    expect(copyInteraction).toHaveBeenCalledWith(state.row);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: ACTION_ID,
        viewerUserId: 'usr_a',
        revealedItemId: THEIRS,
        revealedItemOwner: 'system',
        revealedActionType: 'apply',
        revealedActionStatusAtView: 'accepted',
      }),
    );
  });

  it('serves the stored contact of the requesting exchange to the record owner on the holding exchange', async () => {
    state.row = { ...REQUEST_ROW };
    peerOf.mockResolvedValue('exchange-a.local');
    const res = await get('usr_b');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ revealed: true, exchange: 'exchange-a.local', other_actor: { contact: CONTACT } });
    expect(copyInteraction).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ viewerUserId: 'usr_b', revealedItemId: THEIRS, revealedItemOwner: 'ref_abc' }),
    );
  });

  it('is refused PII_NOT_REVEALED before a reveal status, with nothing read or audited', async () => {
    state.row = { ...COPY_ROW, action_status: 'created' };
    const res = await get('usr_a');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('PII_NOT_REVEALED');
    expect(stored).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('answers revealed:false, unaudited, while the other exchange\'s contact has not arrived', async () => {
    stored.mockResolvedValue(null);
    const res = await get('usr_a');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ revealed: false, other_actor: {} });
    expect(res.json().other_actor.contact).toBeUndefined();
    expect(audit).not.toHaveBeenCalled();
  });

  it('withholds the contact while the viewer\'s own profile is not live', async () => {
    snapshot.mockResolvedValue({ lifecycle_status: 'paused' });
    const res = await get('usr_a');
    expect(res.json()).toMatchObject({ revealed: false, reveal_blocked_reason: 'self' });
    expect(stored).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  describe("with this exchange's copy of the other side", () => {
    const COPY_ITEM = {
      item_id: THEIRS,
      item_network: 'exchange-b.local',
      item_domain: 'provider',
      item_type: 'job_1.0',
      item_instance_url: 'http://b.local',
      item_schema_url: 'http://a.local/schemas/blue_dot/provider/job_1.0/attributes.yaml',
      item_state: { title: 'Welder' },
      item_locations: [],
      created_by: 'system',
      lifecycle_status: 'live',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    };
    beforeEach(() => {
      copies.mockResolvedValue({ items: [COPY_ITEM] });
    });

    it('shows the copy before a reveal status, without the contact or an audit', async () => {
      state.row = { ...COPY_ROW, action_status: 'created' };
      const res = await get('usr_a');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        revealed: false,
        exchange: 'exchange-b.local',
        other_actor: { item: { item_id: THEIRS, item_state: { title: 'Welder' } } },
      });
      expect(res.json().other_actor.contact).toBeUndefined();
      expect(copies).toHaveBeenCalledWith(
        expect.objectContaining({
          item_id: THEIRS,
          item_network: 'exchange-b.local',
          item_domain: 'provider',
          includePrivateState: false,
        }),
      );
      expect(stored).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    it('shows the copy with the contact in its own fields on a reveal status', async () => {
      const res = await get('usr_a');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        revealed: true,
        other_actor: {
          // name and email go to the fields contact_fields names; phone has none.
          item: { item_id: THEIRS, item_state: { title: 'Welder', employer: 'Asha', hrEmail: 'asha@example.org' } },
          contact: CONTACT,
        },
      });
      expect(res.json().other_actor.item.item_state.phone).toBeUndefined();
    });

    it('looks up the sender on the holding exchange by its own id', async () => {
      state.row = { ...REQUEST_ROW, action_status: 'created' };
      peerOf.mockResolvedValue('exchange-a.local');
      const res = await get('usr_b');
      expect(res.statusCode).toBe(200);
      expect(copies).toHaveBeenCalledWith(
        expect.objectContaining({ item_id: THEIRS, item_network: 'exchange-a.local', item_domain: 'seeker' }),
      );
    });

    it('treats a copy that is not live as absent', async () => {
      copies.mockResolvedValue({ items: [{ ...COPY_ITEM, lifecycle_status: 'retired' }] });
      state.row = { ...COPY_ROW, action_status: 'created' };
      const res = await get('usr_a');
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('PII_NOT_REVEALED');
    });

    it('carries on without the copy when it cannot be read', async () => {
      copies.mockRejectedValue(new Error('db down'));
      const res = await get('usr_a');
      expect(res.statusCode).toBe(200);
      expect(res.json().other_actor).toEqual({ contact: CONTACT });
    });
  });

  it('still refuses a non-participant first', async () => {
    const res = await get('someone');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('NOT_ACTION_PARTICIPANT');
  });

  it('keeps 501 for a cross-instance row that is not an exchange row', async () => {
    peerOf.mockResolvedValue(null);
    state.row = { ...COPY_ROW, target_item_network: 'blue_dot' };
    const res = await get('usr_a');
    expect(res.statusCode).toBe(501);
    expect(res.json().error).toBe('CROSS_INSTANCE_REVEAL_NOT_SUPPORTED');
  });
});

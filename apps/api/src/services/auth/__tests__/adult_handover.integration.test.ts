/**
 * Handing a minor's profiles to the young adult at 18 (#1110), against
 * Postgres and Redis: the subject signs in at 19, the profiles and their
 * actions move to a new account on the child's contact, the under-18 gate
 * turns off and the guardian is notified. A second sign-in changes nothing.
 *
 *   pnpm --filter api test:integration src/services/auth/__tests__/adult_handover.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { NotifyEvent, NotifyResult } from '@dpg/notification';
import { GUARDIAN_HANDOVER } from '@dpg/notification';
import { ensureActionEventPartition, ensureActionPartition, ensureItemPartition } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { item_metrics, profile_contact, user_identities, users } from '@api/db/postgres/schema';
import {
  createAccount,
  findAccountBySubject,
  findIdentitiesBySubject,
  findOrCreateContact,
  insertChildIdentity,
  readContact,
} from '@/services/accounts/account_store';
import type { IdentityRow } from '@/services/accounts/account_store';
import { handOverIfAdult } from '@/services/auth/adult_handover';
import { provisionUserFromClaims } from '@/services/auth/provisioning';
import { isMinorProfile } from '@/services/minor_profile';

const sent = vi.hoisted(() => [] as NotifyEvent[]);
vi.mock('@/utils/notificationClient', () => ({
  getNotificationClient: () => ({
    send: async (event: NotifyEvent): Promise<NotifyResult> => {
      sent.push(event);
      return { ok: true, status: 202, body: { notification_event_id: 'ne', correlation_id: 'c' } };
    },
  }),
}));
vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return { ...actual, authConfig: { ...actual.authConfig, keycloak_enabled: true } };
});

const NETWORK = 'handover_net';
const DOMAIN = 'student';
const ITEM_TYPE = 'profile_1.0';
const ACTION_TYPE = 'connect';
const YEAR = new Date().getUTCFullYear();

const log = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
} as unknown as FastifyBaseLogger;

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
// The handover itself does not read MINOR_SESSIONS_ENABLED (the binding that calls it does), so this runs in CI.
const describeIf = pg_url ? describe : describe.skip;

let seq = 0;
const freshPhone = (): string => {
  seq += 1;
  return `+9196${String(Date.now() % 1e6).padStart(6, '0')}${String(seq % 100).padStart(2, '0')}`;
};

async function seedGuardian(): Promise<{ id: string; phone: string }> {
  const id = randomUUID();
  const phone = freshPhone();
  const result = await createAccount({
    id,
    accountType: 'participant',
    subject: id,
    phone,
    email: `g-${id}@example.org`,
    phoneVerified: true,
    emailVerified: true,
    name: 'Guardian',
    actor: 'service:test',
    account: { age: 42 },
  });
  if (!result.ok) throw new Error(`guardian seed failed: ${result.code}`);
  return { id, phone };
}

/** A child on their own phone: their own sign-in, a child row on the guardian's account. */
const childPhones = new Map<string, string>();

async function seedChild(guardianId: string, sub: string = randomUUID()): Promise<IdentityRow> {
  const phone = freshPhone();
  childPhones.set(sub, phone);
  return db.transaction(async (tx) => {
    const contactId = await findOrCreateContact(tx, { phone }, `account:${guardianId}`);
    const inserted = await insertChildIdentity(tx, {
      subject: sub,
      userId: guardianId,
      subjectContactId: contactId,
      label: 'Asha',
      actor: `account:${guardianId}`,
    });
    if (!inserted.ok) throw new Error(inserted.code);
    return inserted.row;
  });
}

async function seedProfile(owner: string, child: IdentityRow, birthYear: number): Promise<string> {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, lifecycle_status, subject_birth_year)
    VALUES (${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, 'http://x', 'http://x/schema', ${owner}, 'live', ${birthYear})
    RETURNING item_id
  `);
  const itemId = inserted.rows[0]?.item_id;
  if (!itemId || !child.subjectContactId) throw new Error('profile seed failed');
  await db.insert(profile_contact).values({
    itemId,
    itemNetwork: NETWORK,
    itemDomain: DOMAIN,
    itemType: ITEM_TYPE,
    contactId: child.subjectContactId,
    role: 'subject',
    subjectIdentityId: child.id,
    createdBy: `account:${owner}`,
  });
  await db.insert(item_metrics).values({
    itemId,
    itemNetwork: NETWORK,
    itemDomain: DOMAIN,
    itemType: ITEM_TYPE,
    ownerUserId: owner,
    displayName: 'Asha',
    lastComputedAt: new Date(),
  });
  return itemId;
}

async function seedAction(sourceItem: string, sourceOwner: string, targetItem: string, targetOwner: string) {
  const actionId = randomUUID();
  await db.execute(sql`
    INSERT INTO item_actions (
      partition_network, action_id, action_type,
      source_item_network, source_item_domain, source_item_type, source_item_id, source_item_instance_url, source_item_owner,
      target_item_network, target_item_domain, target_item_type, target_item_id, target_item_instance_url, target_item_owner,
      action_status
    ) VALUES (
      ${NETWORK}, ${actionId}, ${ACTION_TYPE},
      ${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, ${sourceItem}, 'http://x', ${sourceOwner},
      ${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, ${targetItem}, 'http://x', ${targetOwner},
      'pending'
    )
  `);
  return actionId;
}

async function seedEvent(actionId: string, sourceItem: string, sourceOwner: string, targetItem: string, targetOwner: string) {
  await db.execute(sql`
    INSERT INTO action_events (
      action_type, partition_network, origin_instance_domain, action_id, action_status, update_count,
      source_item_network, source_item_domain, source_item_type, source_item_id, source_item_instance_url, source_item_owner,
      target_item_network, target_item_domain, target_item_type, target_item_id, target_item_instance_url, target_item_owner
    ) VALUES (
      ${ACTION_TYPE}, ${NETWORK}, 'local', ${actionId}, 'pending', 0,
      ${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, ${sourceItem}, 'http://x', ${sourceOwner},
      ${NETWORK}, ${DOMAIN}, ${ITEM_TYPE}, ${targetItem}, 'http://x', ${targetOwner}
    )
  `);
}

/** The action ids `GET /event/fetch` lists for this user and item (its default owner filter). */
const visibleEvents = async (userId: string, itemId: string) => {
  const rows = await db.execute<{ action_id: string }>(sql`
    SELECT action_id FROM action_events
    WHERE partition_network = ${NETWORK}
      AND (source_item_id = ${itemId} OR target_item_id = ${itemId})
      AND (source_item_owner = ${userId} OR target_item_owner = ${userId})
    ORDER BY action_id
  `);
  return rows.rows.map((r) => r.action_id).sort();
};

const readItem = async (itemId: string) => {
  const rows = await db.execute<{ created_by: string; subject_birth_year: number | null; lifecycle_status: string; version: number; updated_by: string | null }>(
    sql`SELECT created_by, subject_birth_year, lifecycle_status, version, updated_by FROM items WHERE item_network = ${NETWORK} AND item_id = ${itemId}`,
  );
  const row = rows.rows[0];
  if (!row) throw new Error('item missing');
  return row;
};

const readAction = async (actionId: string) => {
  const rows = await db.execute<{ source_item_owner: string; target_item_owner: string }>(
    sql`SELECT source_item_owner, target_item_owner FROM item_actions WHERE partition_network = ${NETWORK} AND action_id = ${actionId}`,
  );
  return rows.rows[0];
};

const subjectLinks = (itemId: string) =>
  db
    .select()
    .from(profile_contact)
    .where(and(eq(profile_contact.itemId, itemId), eq(profile_contact.role, 'subject')));

const childClaims = (sub: string) =>
  ({
    sub,
    iss: 'http://kc/realms/bluedots',
    aud: ['signals-ui'],
    azp: 'signals-ui',
    exp: 9999999999,
    phone_number: childPhones.get(sub),
    phone_number_verified: true,
  }) as Parameters<typeof provisionUserFromClaims>[0];

describeIf('handover at 18 (integration)', () => {
  beforeAll(async () => {
    await ensureItemPartition(db, NETWORK, DOMAIN);
    await ensureActionPartition(db, NETWORK, ACTION_TYPE);
    await ensureActionEventPartition(db, NETWORK, ACTION_TYPE);
  });

  beforeEach(() => {
    sent.length = 0;
  });

  it('the subject signs in at 19: the owner moves, the gate turns off and the guardian is notified', async () => {
    const guardian = await seedGuardian();
    const stranger = await seedGuardian();
    const sub = randomUUID();
    const child = await seedChild(guardian.id, sub);
    const profile = await seedProfile(guardian.id, child, YEAR - 19);
    const strangerProfile = await seedProfile(stranger.id, await seedChild(stranger.id), YEAR - 30);
    const sentAction = await seedAction(profile, guardian.id, strangerProfile, stranger.id);
    const receivedAction = await seedAction(strangerProfile, stranger.id, profile, guardian.id);
    await seedEvent(sentAction, profile, guardian.id, strangerProfile, stranger.id);
    await seedEvent(receivedAction, strangerProfile, stranger.id, profile, guardian.id);
    const before = await readItem(profile);
    expect(isMinorProfile(before)).toBe(false);

    const result = await handOverIfAdult(child, sub, log);

    expect(result.kind).toBe('handed_over');
    // The child row is now the young adult's own account and sign-in.
    const account = await findAccountBySubject(sub);
    expect(account).toMatchObject({ id: sub, accountType: 'participant', age: 19, domains: [DOMAIN], createdBy: `account:${sub}` });
    expect(account?.contactId).toBe(child.subjectContactId);
    expect(await findIdentitiesBySubject(sub)).toEqual([
      expect.objectContaining({ role: 'owner', userId: sub, subjectContactId: null }),
    ]);
    expect(await db.select().from(user_identities).where(eq(user_identities.id, child.id))).toHaveLength(0);
    expect((await readContact(sub))?.name).toBe('Asha');

    // The profile moved, the minor marker is gone, lifecycle unchanged.
    const after = await readItem(profile);
    expect(after).toMatchObject({ created_by: sub, subject_birth_year: null, lifecycle_status: 'live', updated_by: `account:${sub}` });
    expect(after.version).toBe(before.version + 1);
    expect(await subjectLinks(profile)).toHaveLength(0);
    const [metrics] = await db.select().from(item_metrics).where(eq(item_metrics.itemId, profile));
    expect(metrics?.ownerUserId).toBe(sub);

    // Both sides of its actions follow; the counterparty is untouched.
    expect(await readAction(sentAction)).toEqual({ source_item_owner: sub, target_item_owner: stranger.id });
    expect(await readAction(receivedAction)).toEqual({ source_item_owner: stranger.id, target_item_owner: sub });

    // Past events follow too: the young adult sees them, the guardian no longer does, the counterparty still does.
    const both = [sentAction, receivedAction].sort();
    expect(await visibleEvents(sub, profile)).toEqual(both);
    expect(await visibleEvents(guardian.id, profile)).toEqual([]);
    expect(await visibleEvents(stranger.id, profile)).toEqual(both);

    // The guardian is told once.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      event_type: GUARDIAN_HANDOVER,
      domain: DOMAIN,
      to: { email: `g-${guardian.id}@example.org`, phone: guardian.phone },
      variables: { childName: 'Asha', profileCount: 1 },
    });

    // The next sign-in is an ordinary adult account: no MINOR_ACCOUNT.
    const signIn = await provisionUserFromClaims(childClaims(sub), log, (await findIdentitiesBySubject(sub))[0]);
    expect(signIn.ok ? signIn.user.id : signIn.code).toBe(sub);
  });

  it('a second sign-in changes nothing', async () => {
    const guardian = await seedGuardian();
    const sub = randomUUID();
    const child = await seedChild(guardian.id, sub);
    const profile = await seedProfile(guardian.id, child, YEAR - 19);

    expect((await handOverIfAdult(child, sub, log)).kind).toBe('handed_over');
    const once = await readItem(profile);
    // A stale copy of the child row (another tab, a racing request) is told the row is gone.
    expect(await handOverIfAdult(child, sub, log)).toEqual({ kind: 'gone' });

    expect(await readItem(profile)).toEqual(once);
    expect(sent).toHaveLength(1);
  });

  it('at 18 nothing moves', async () => {
    const guardian = await seedGuardian();
    const sub = randomUUID();
    const child = await seedChild(guardian.id, sub);
    const profile = await seedProfile(guardian.id, child, YEAR - 18);

    expect(await handOverIfAdult(child, sub, log)).toEqual({ kind: 'none' });
    expect((await readItem(profile)).created_by).toBe(guardian.id);
    expect(await findAccountBySubject(sub)).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('waits until every profile of the subject is an adult’s', async () => {
    const guardian = await seedGuardian();
    const sub = randomUUID();
    const child = await seedChild(guardian.id, sub);
    await seedProfile(guardian.id, child, YEAR - 19);
    const younger = await seedProfile(guardian.id, child, YEAR - 17);

    expect(await handOverIfAdult(child, sub, log)).toEqual({ kind: 'none' });
    expect((await readItem(younger)).created_by).toBe(guardian.id);
  });

  it('a child on the guardian’s shared contact keeps the guardian as owner', async () => {
    const guardian = await seedGuardian();
    const child = await seedChild(guardian.id, guardian.id);
    const profile = await seedProfile(guardian.id, child, YEAR - 19);

    expect(await handOverIfAdult(child, guardian.id, log)).toEqual({ kind: 'none' });
    expect((await readItem(profile)).created_by).toBe(guardian.id);
    expect(sent).toHaveLength(0);
  });

  it('a child contact that already holds an account is refused and nothing moves', async () => {
    const guardian = await seedGuardian();
    const sub = randomUUID();
    const child = await seedChild(guardian.id, sub);
    const profile = await seedProfile(guardian.id, child, YEAR - 19);
    // Someone else's account now sits on the child's contact.
    await db.insert(users).values({
      id: randomUUID(),
      accountType: 'participant',
      contactId: child.subjectContactId,
      createdBy: 'service:test',
      updatedBy: 'service:test',
    });

    expect(await handOverIfAdult(child, sub, log)).toEqual({ kind: 'contact_taken' });
    expect((await readItem(profile)).created_by).toBe(guardian.id);
    expect(await db.select().from(user_identities).where(eq(user_identities.id, child.id))).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });

  it('an owner row is never handed over', async () => {
    const guardian = await seedGuardian();
    const [owner] = await findIdentitiesBySubject(guardian.id);
    if (!owner) throw new Error('owner row missing');
    expect(await handOverIfAdult(owner, guardian.id, log)).toEqual({ kind: 'none' });
  });
});

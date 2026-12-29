/**
 * #1048 — moving one profile to another custodian org.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/services/items/__tests__/move_custodian.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { item_metrics } from '@api/db/postgres/schema/metrics';
import { ensureItemPartition, items } from '@dpg/database';
import { resolveBindings, type ResolvedBinding } from '@/routes/v1/__tests__/integration_helpers';
import { lookup_target_for_acting } from '@/routes/v1/action/_resolve_acting_actor';
import { holdsProfileOf, readItemsForUser } from '@/routes/v1/admin/_participant_items';
import { deleteAccount, updateAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { recompute_aggregator_domain_metrics } from '@/services/metrics/recompute';
import { check_and_refresh_if_stale } from '@/services/metrics/staleness';
import { lockCustody } from '@/services/metrics/custody_lock';
import { moveCustodian } from '../move_custodian';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const accountIds: string[] = [];
let primary: ResolvedBinding;

// Orgs and coordinators live in aggregator-dpg; here they are only ids.
const COORDINATOR_A = randomUUID();
const COORDINATOR_B = randomUUID();

const seedOwner = async (onboardedByOrgId: string): Promise<string> => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'participant' });
  accountIds.push(id);
  await updateAccount(id, { onboardedByOrgId, onboardedByCoordinatorId: COORDINATOR_A }, 'service:integration-test');
  return id;
};

const insertProfile = async (owner: string, custodian: string, status = 'live'): Promise<string> => {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, custodian_org_id, custodian_coordinator_id, lifecycle_status)
    VALUES (${primary.network}, ${primary.domain}, ${primary.item_type}, 'http://x', 'http://x/schema', ${owner}, ${custodian}, ${COORDINATOR_A}, ${status})
    RETURNING item_id
  `);
  const itemId = inserted.rows[0]?.item_id;
  if (!itemId) throw new Error('item insert returned no id');
  return itemId;
};

const heldBy = (org: string) => eq(items.custodian_org_id, org);

const keyOf = (item_id: string) => ({
  item_network: primary.network,
  item_domain: primary.domain,
  item_type: primary.item_type,
  item_id,
});

const custodianOf = async (itemId: string) => {
  const [row] = await db
    .select({ custodian: items.custodian_org_id, updated_at: items.updated_at, updated_by: items.updated_by, version: items.version })
    .from(items)
    .where(eq(items.item_id, itemId));
  return row;
};

/** The rows an org's dashboard and export read: the same filter both routes use. */
const metricItemsOf = async (orgId: string): Promise<string[]> => {
  const rows = await db
    .select({ itemId: item_metrics.itemId })
    .from(item_metrics)
    .where(and(eq(item_metrics.onboardedByOrgId, orgId), eq(item_metrics.itemDomain, primary.domain)));
  return rows.map((r) => r.itemId).sort();
};

describeIf('move profile custodian (integration)', () => {
  let orgA: string;
  let orgB: string;
  let owner: string;
  let moved: string;
  let kept: string;

  beforeAll(async () => {
    ({ primary } = await resolveBindings());
    await ensureItemPartition(db, primary.network, primary.domain);
  });

  beforeEach(async () => {
    orgA = randomUUID();
    orgB = randomUUID();
    owner = await seedOwner(orgA);
    moved = await insertProfile(owner, orgA);
    kept = await insertProfile(owner, orgA);
    await recompute_aggregator_domain_metrics(orgA, primary.domain);
  });

  afterAll(async () => {
    for (const id of accountIds) {
      await db.execute(sql`DELETE FROM item_metrics WHERE owner_user_id = ${id}`);
      await db.execute(sql`DELETE FROM items WHERE created_by = ${id}`);
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
  });

  it('moves one of two profiles and leaves the other with its custodian and metrics row', async () => {
    expect(await metricItemsOf(orgA)).toEqual([kept, moved].sort());
    const before = await custodianOf(moved);

    const outcome = await moveCustodian({ ...keyOf(moved), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test');

    expect(outcome).toEqual({ kind: 'moved', from_org_id: orgA, to_org_id: orgB });
    const after = await custodianOf(moved);
    expect(after?.custodian).toBe(orgB);
    expect(after).toMatchObject({ updated_by: 'account:test', version: (before?.version ?? 0) + 1 });
    expect(after && before && after.updated_at.getTime() >= before.updated_at.getTime()).toBe(true);
    expect((await custodianOf(kept))?.custodian).toBe(orgA);
    // The old org's dashboard/export rows lose the profile at once; the other stays.
    expect(await metricItemsOf(orgA)).toEqual([kept]);
    expect(await metricItemsOf(orgB)).toEqual([moved]);
  });

  it('old org staleness recompute never brings the moved profile back; the new org recomputes and counts it', async () => {
    await moveCustodian({ ...keyOf(moved), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test');

    await check_and_refresh_if_stale(orgA, primary.domain, true);
    expect(await metricItemsOf(orgA)).toEqual([kept]);

    const refreshed = await check_and_refresh_if_stale(orgB, primary.domain);
    expect(refreshed.refreshed).toBe(true);
    expect(await metricItemsOf(orgB)).toEqual([moved]);
  });

  it('the new org counts a moved profile that had no metrics row yet', async () => {
    const fresh = await insertProfile(owner, orgA);
    await moveCustodian({ ...keyOf(fresh), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test');

    await check_and_refresh_if_stale(orgB, primary.domain);
    expect(await metricItemsOf(orgB)).toEqual([fresh]);
  });

  it('moves a profile between two coordinators of one org, with its metrics row', async () => {
    const outcome = await moveCustodian({ ...keyOf(moved), to_org_id: orgA, to_coordinator_id: COORDINATOR_B }, 'account:test');
    expect(outcome.kind).toBe('moved');
    expect(await lookup_target_for_acting(owner, keyOf(moved))).toEqual({ custodian_org_id: orgA, custodian_coordinator_id: COORDINATOR_B });
    expect(await lookup_target_for_acting(owner, keyOf(kept))).toEqual({ custodian_org_id: orgA, custodian_coordinator_id: COORDINATOR_A });
    const [metric] = await db
      .select({ coordinator: item_metrics.onboardedByCoordinatorId })
      .from(item_metrics)
      .where(eq(item_metrics.itemId, moved));
    expect(metric?.coordinator).toBe(COORDINATOR_B);
  });

  it('moving to the current custodian is a no-op', async () => {
    const before = await custodianOf(moved);
    expect(await moveCustodian({ ...keyOf(moved), to_org_id: orgA, to_coordinator_id: COORDINATOR_A }, 'account:test')).toEqual({ kind: 'unchanged', from_org_id: orgA });
    expect(await custodianOf(moved)).toEqual(before);
  });

  it('refuses a retired profile and an unknown one, changing nothing', async () => {
    const retired = await insertProfile(owner, orgA, 'retired');

    expect(await moveCustodian({ ...keyOf(retired), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test')).toEqual({ kind: 'retired' });
    expect(await moveCustodian({ ...keyOf(randomUUID()), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test')).toEqual({ kind: 'not_found' });

    expect((await custodianOf(moved))?.custodian).toBe(orgA);
    expect((await custodianOf(retired))?.custodian).toBe(orgA);
    expect(await metricItemsOf(orgA)).toEqual([kept, moved].sort());
    expect(await metricItemsOf(orgB)).toEqual([]);
  });

  it('acting-on-behalf and participant reads follow the profile, per profile', async () => {
    await moveCustodian({ ...keyOf(moved), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test');

    expect(await lookup_target_for_acting(owner, keyOf(moved))).toEqual({ custodian_org_id: orgB, custodian_coordinator_id: COORDINATOR_B });
    expect(await lookup_target_for_acting(owner, keyOf(kept))).toEqual({ custodian_org_id: orgA, custodian_coordinator_id: COORDINATOR_A });
    // A profile that is not the user's reads as having no custodian for them.
    const other = await seedOwner(orgA);
    expect(await lookup_target_for_acting(other, keyOf(moved))).toEqual({ custodian_org_id: null, custodian_coordinator_id: null });

    const forA = await readItemsForUser(owner, { reach: heldBy(orgA) });
    const forB = await readItemsForUser(owner, { reach: heldBy(orgB) });
    expect(forA.map((i) => i.item_id)).toEqual([kept]);
    expect(forB.map((i) => i.item_id)).toEqual([moved]);
    expect(await holdsProfileOf(owner, heldBy(orgB))).toBe(true);
    expect(await holdsProfileOf(other, heldBy(orgB))).toBe(false);
  });

  // I-3: a move and a recompute of the old org must not interleave, or the
  // recompute writes the moved profile's row back under the old org.
  const pendingAfter = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
    const marker = Symbol('pending');
    const winner = await Promise.race([p.then(() => null), new Promise((r) => setTimeout(() => r(marker), ms))]);
    return winner === marker;
  };

  /** Opens a transaction holding the custody lock until `release` is called. */
  const holdCustodyLock = (orgs: string[], whileHeld: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>) => {
    let release = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let held = () => {};
    const acquired = new Promise<void>((r) => {
      held = r;
    });
    const done = db.transaction(async (tx) => {
      await lockCustody(tx, orgs, primary.domain);
      await whileHeld(tx);
      held();
      await released;
    });
    return { acquired, release, done };
  };

  it('a move waits while a recompute of the old org holds its custody lock', async () => {
    // Stands in for a recompute of A between its read and its writes; it touches
    // no row yet, so only the custody lock can hold the move back.
    const recomputeA = holdCustodyLock([orgA], async () => {});
    await recomputeA.acquired;

    const move = moveCustodian({ ...keyOf(moved), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test');
    expect(await pendingAfter(move, 300)).toBe(true);

    recomputeA.release();
    await recomputeA.done;
    expect(await move).toMatchObject({ kind: 'moved' });
    expect(await metricItemsOf(orgA)).toEqual([kept]);
    expect(await metricItemsOf(orgB)).toEqual([moved]);
  });

  it('an old-org recompute waits for an in-flight move and then leaves the moved profile out', async () => {
    // Stands in for a move that has written but not committed.
    const move = holdCustodyLock([orgA, orgB], async (tx) => {
      await tx.update(items).set({ custodian_org_id: orgB }).where(eq(items.item_id, moved));
      await tx.update(item_metrics).set({ onboardedByOrgId: orgB }).where(eq(item_metrics.itemId, moved));
    });
    await move.acquired;

    const recomputeA = recompute_aggregator_domain_metrics(orgA, primary.domain);
    expect(await pendingAfter(recomputeA, 300)).toBe(true);

    move.release();
    await move.done;
    await recomputeA;
    expect(await metricItemsOf(orgA)).toEqual([kept]);
    expect(await metricItemsOf(orgB)).toEqual([moved]);
  });

  it('concurrent moves and recomputes of both orgs never deadlock and end consistent', async () => {
    await Promise.all([
      moveCustodian({ ...keyOf(moved), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test'),
      recompute_aggregator_domain_metrics(orgA, primary.domain),
      moveCustodian({ ...keyOf(kept), to_org_id: orgB, to_coordinator_id: COORDINATOR_B }, 'account:test'),
      recompute_aggregator_domain_metrics(orgB, primary.domain),
    ]);
    await recompute_aggregator_domain_metrics(orgB, primary.domain);
    expect(await metricItemsOf(orgA)).toEqual([]);
    expect(await metricItemsOf(orgB)).toEqual([kept, moved].sort());
  });
});

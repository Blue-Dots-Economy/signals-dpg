/**
 * #1045 — every profile stores its custodian org, and metrics count by it.
 * #1062 — the custodian is resolved per profile, so one person may hold
 * profiles in several domains under different custodians.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/services/items/__tests__/custodian.integration.test.ts
 */
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { item_metrics } from '@api/db/postgres/schema/metrics';
import { ensureItemPartition, items } from '@dpg/database';
import {
  generateMinimalItemState,
  resolveBindings,
  type ResolvedBinding,
} from '@/routes/v1/__tests__/integration_helpers';
import { apiConfig } from '@/config';
import { tagUserWithDefaultAggregator } from '@/services/aggregator/default_aggregator';
import { deleteAccount, findAccountById, updateAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { recompute_aggregator_domain_metrics } from '@/services/metrics/recompute';
import type { DbOrTx } from '../../db_types';
import { createItemInternal } from '../../item_service';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const accountIds: string[] = [];
let primary: ResolvedBinding;
// Orgs and coordinators live in aggregator-dpg; here they are only ids.
const COORDINATOR = randomUUID();
const DEFAULT_COORDINATOR = randomUUID();
/** Default aggregator of `ownBinding`, the person's other domain. */
const defaultOrg = randomUUID();
/** Default aggregator of the served `primary` binding, where profiles are created. */
const primaryDefault = randomUUID();
const configuredDefaults = apiConfig.default_aggregators;

// A second domain for the same person. Not served, so its profiles are inserted raw.
const ownBinding = { network: `net_${run}`, domain: `dom_${run}` };

const setPrimaryNominated = (on: boolean) => {
  apiConfig.default_aggregators = new Map([
    [`${ownBinding.network}/${ownBinding.domain}`, { org_id: defaultOrg, coordinator_id: DEFAULT_COORDINATOR }],
    ...(on ? [[`${primary.network}/${primary.domain}`, { org_id: primaryDefault, coordinator_id: DEFAULT_COORDINATOR }] as const] : []),
  ]);
};

const seedOwner = async (onboardedByOrgId?: string): Promise<string> => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'participant' });
  accountIds.push(id);
  if (onboardedByOrgId) {
    await updateAccount(id, { onboardedByOrgId, onboardedByCoordinatorId: COORDINATOR }, 'service:integration-test');
  }
  return id;
};

const tagOwner = (exec: DbOrTx, owner: string, binding: { network: string; domain: string }) =>
  tagUserWithDefaultAggregator(exec, owner, binding.network, binding.domain, `account:${owner}`);

const createProfile = (
  owner: string,
  opts: { tagFirst?: boolean; actingAggregatorOrgId?: string } = {},
) =>
  db.transaction(async (tx) => {
    if (opts.tagFirst) await tagOwner(tx, owner, primary);
    return createItemInternal(tx, {
      item_network: primary.network,
      item_domain: primary.domain,
      item_type: primary.item_type,
      item_state: generateMinimalItemState(primary.schema),
      created_by: owner,
      actor: `account:${owner}`,
      custodian: opts.actingAggregatorOrgId
        ? { org_id: opts.actingAggregatorOrgId, coordinator_id: COORDINATOR }
        : undefined,
    });
  });

const insertRawItem = async (
  owner: string,
  custodian: string | null,
  binding: { network: string; domain: string } = primary,
): Promise<string> => {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, custodian_org_id, custodian_coordinator_id, lifecycle_status)
    VALUES (${binding.network}, ${binding.domain}, ${primary.item_type}, 'http://x', 'http://x/schema', ${owner}, ${custodian}, ${custodian === null ? null : COORDINATOR}, 'live')
    RETURNING item_id
  `);
  const itemId = inserted.rows[0]?.item_id;
  if (!itemId) throw new Error('item insert returned no id');
  return itemId;
};

const custodianOf = async (itemId: string): Promise<string | null | undefined> => {
  const [row] = await db
    .select({ custodian: items.custodian_org_id })
    .from(items)
    .where(eq(items.item_id, itemId));
  return row?.custodian;
};

const coordinatorOf = async (itemId: string): Promise<string | null | undefined> => {
  const [row] = await db
    .select({ coordinator: items.custodian_coordinator_id })
    .from(items)
    .where(eq(items.item_id, itemId));
  return row?.coordinator;
};

describeIf('profile custodian (integration)', () => {
  beforeAll(async () => {
    ({ primary } = await resolveBindings());
    await ensureItemPartition(db, primary.network, primary.domain);
    await ensureItemPartition(db, ownBinding.network, ownBinding.domain);
    setPrimaryNominated(true);
  });

  afterAll(async () => {
    for (const id of accountIds) {
      await db.execute(sql`DELETE FROM item_metrics WHERE owner_user_id = ${id}`);
      await db.execute(sql`DELETE FROM items WHERE created_by = ${id}`);
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    apiConfig.default_aggregators = configuredDefaults;
  });

  it('an aggregator creating on the person\'s behalf becomes the custodian; the onboarding org stays', async () => {
    const onboardingOrg = randomUUID();
    const actingOrg = randomUUID();
    const owner = await seedOwner(onboardingOrg);

    const { itemId } = await createProfile(owner, { actingAggregatorOrgId: actingOrg });

    expect(await custodianOf(itemId)).toBe(actingOrg);
    expect(await coordinatorOf(itemId)).toBe(COORDINATOR);
    expect((await findAccountById(owner))?.onboardedByOrgId).toBe(onboardingOrg);
  });

  it("without an acting aggregator the custodian is the profile's own domain default, not the onboarding org", async () => {
    const owner = await seedOwner();
    // A profile in another domain, under that domain's default.
    await tagOwner(db, owner, ownBinding);
    const otherItem = await insertRawItem(owner, defaultOrg, ownBinding);
    expect((await findAccountById(owner))?.onboardedByOrgId).toBe(defaultOrg);

    const { itemId } = await createProfile(owner);

    expect(await custodianOf(itemId)).toBe(primaryDefault);
    expect(await custodianOf(otherItem)).toBe(defaultOrg);
    expect((await findAccountById(owner))?.onboardedByOrgId).toBe(defaultOrg);
  });

  it("a same-domain profile keeps the custodian of the person's newest profile, including after a move", async () => {
    const onboardingOrg = randomUUID();
    const movedTo = randomUUID();
    const owner = await seedOwner(onboardingOrg);
    const held = await insertRawItem(owner, onboardingOrg);

    const { itemId: second } = await createProfile(owner);
    expect(await custodianOf(second)).toBe(onboardingOrg);
    expect(await coordinatorOf(second)).toBe(COORDINATOR);

    // Custody of the newest profile moves; the next profile follows it.
    await db.execute(sql`UPDATE items SET custodian_org_id = ${movedTo} WHERE item_id = ${second}`);
    const { itemId: third } = await createProfile(owner);
    expect(await custodianOf(third)).toBe(movedTo);
    expect(await custodianOf(held)).toBe(onboardingOrg);
  });

  it('a retired profile does not decide the custodian', async () => {
    const retiredOrg = randomUUID();
    const owner = await seedOwner();
    const retired = await insertRawItem(owner, retiredOrg);
    await db.execute(sql`UPDATE items SET lifecycle_status = 'retired' WHERE item_id = ${retired}`);

    const { itemId } = await createProfile(owner);
    expect(await custodianOf(itemId)).toBe(primaryDefault);
  });

  it("create records the profile's domain on the account once", async () => {
    const owner = await seedOwner();
    await createProfile(owner);
    await createProfile(owner);
    expect((await findAccountById(owner))?.domains).toEqual([primary.domain]);
  });

  it('self sign-up with a default aggregator: custodian is the org tagging just set', async () => {
    const owner = await seedOwner();

    const { itemId: item_id } = await createProfile(owner, { tagFirst: true });

    expect((await findAccountById(owner))?.onboardedByOrgId).toBe(primaryDefault);
    expect(await custodianOf(item_id)).toBe(primaryDefault);
    expect(await coordinatorOf(item_id)).toBe(DEFAULT_COORDINATOR);
  });

  it('self sign-up without a default aggregator: no custodian, filled in when the account is tagged later', async () => {
    const owner = await seedOwner();
    setPrimaryNominated(false);
    try {
      const { itemId: item_id } = await createProfile(owner);
      expect(await custodianOf(item_id)).toBeNull();

      setPrimaryNominated(true);
      const { tagged } = await tagOwner(db, owner, primary);
      expect(tagged).toBe(true);
      expect(await custodianOf(item_id)).toBe(primaryDefault);
      expect(await coordinatorOf(item_id)).toBe(DEFAULT_COORDINATOR);
    } finally {
      setPrimaryNominated(true);
    }
  });

  it("tagging for one domain never fills the custodian of the person's profiles in another", async () => {
    const owner = await seedOwner();
    const otherDomainItem = await insertRawItem(owner, null, ownBinding);
    const sameDomainItem = await insertRawItem(owner, null);

    const { tagged } = await tagOwner(db, owner, primary);

    expect(tagged).toBe(true);
    expect(await custodianOf(sameDomainItem)).toBe(primaryDefault);
    expect(await custodianOf(otherDomainItem)).toBeNull();
  });

  it('the migration backfill copies the owner onboarding org onto a pre-migration row', async () => {
    const orgId = randomUUID();
    const owner = await seedOwner(orgId);
    const itemId = await insertRawItem(owner, null);

    const migration = await readFile(
      new URL('../../../../drizzle/0034_items_custodian_org.sql', import.meta.url),
      'utf8',
    );
    const backfill = migration
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .find((s) => s.startsWith('UPDATE items'));
    expect(backfill).toBeTruthy();
    await db.execute(sql.raw(backfill ?? ''));

    expect(await custodianOf(itemId)).toBe(orgId);
  });

  it('recompute counts a profile under its custodian, not the owner onboarding org', async () => {
    const onboardingOrg = randomUUID();
    const custodianOrg = randomUUID();
    const owner = await seedOwner(onboardingOrg);
    const itemId = await insertRawItem(owner, custodianOrg);

    const underCustodian = await recompute_aggregator_domain_metrics(custodianOrg, primary.domain);
    const underOnboarding = await recompute_aggregator_domain_metrics(onboardingOrg, primary.domain);

    expect(underCustodian.processed).toBe(1);
    expect(underOnboarding.processed).toBe(0);
    const [metric] = await db
      .select({ org: item_metrics.onboardedByOrgId })
      .from(item_metrics)
      .where(and(eq(item_metrics.itemId, itemId), eq(item_metrics.itemDomain, primary.domain)));
    expect(metric?.org).toBe(custodianOrg);
  });
});

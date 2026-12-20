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
import { organization } from '@api/db/postgres/schema/auth';
import { item_metrics } from '@api/db/postgres/schema/metrics';
import { ensureItemPartition, items } from '@dpg/database';
import {
  generateMinimalItemState,
  resolveBindings,
  type ResolvedBinding,
} from '@/routes/v1/__tests__/integration_helpers';
import {
  resolveDefaultAggregator,
  tagUserWithDefaultAggregator,
} from '@/services/aggregator/default_aggregator';
import { deleteAccount, findAccountById, updateAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { recompute_aggregator_domain_metrics } from '@/services/metrics/recompute';
import type { DbOrTx } from '../../db_types';
import { createItemInternal } from '../../item_service';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const accountIds: string[] = [];
const orgIds: string[] = [];
let primary: ResolvedBinding;
/** Default aggregator of `ownBinding`, the person's other domain. */
let defaultOrg: string;
/** Default aggregator of the served `primary` binding, where profiles are created. */
let primaryDefault: string;
/** Whether this suite nominated `primaryDefault`, and so may withdraw it. */
let ownsPrimaryDefault = false;

// A binding no other test nominates: a binding may have only one default.
// Not served, so its profiles are inserted raw.
const ownBinding = { network: `net_${run}`, domain: `dom_${run}` };
const primaryKey = () => `${primary.network}/${primary.domain}`;

const setPrimaryNominated = (on: boolean) =>
  db
    .update(organization)
    .set({ defaultForBindings: on ? [primaryKey()] : [] })
    .where(eq(organization.id, primaryDefault));

const seedOrg = async (defaultForBindings: string[] = []): Promise<string> => {
  const id = `org_${randomUUID()}`;
  await db.insert(organization).values({
    metadata: JSON.stringify({ domains: [ownBinding.domain, primary.domain] }),
    id,
    name: `custodian org ${run} ${orgIds.length}`,
    slug: `custodian-${run}-${orgIds.length}`,
    createdAt: new Date(),
    type: 'aggregator',
    defaultForBindings,
  });
  orgIds.push(id);
  return id;
};

const seedOwner = async (onboardedByOrgId?: string): Promise<string> => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'participant' });
  accountIds.push(id);
  if (onboardedByOrgId) {
    await updateAccount(id, { onboardedByOrgId }, 'service:integration-test');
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
      acting_aggregator_org_id: opts.actingAggregatorOrgId,
    });
  });

const insertRawItem = async (
  owner: string,
  custodian: string | null,
  binding: { network: string; domain: string } = primary,
): Promise<string> => {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, custodian_org_id, lifecycle_status)
    VALUES (${binding.network}, ${binding.domain}, ${primary.item_type}, 'http://x', 'http://x/schema', ${owner}, ${custodian}, 'live')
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

describeIf('profile custodian (integration)', () => {
  beforeAll(async () => {
    ({ primary } = await resolveBindings());
    await ensureItemPartition(db, primary.network, primary.domain);
    await ensureItemPartition(db, ownBinding.network, ownBinding.domain);
    defaultOrg = await seedOrg([`${ownBinding.network}/${ownBinding.domain}`]);
    const existing = await resolveDefaultAggregator(db, primary.network, primary.domain);
    if (existing.org_id) {
      primaryDefault = existing.org_id;
    } else {
      primaryDefault = await seedOrg([primaryKey()]);
      ownsPrimaryDefault = true;
    }
  });

  afterAll(async () => {
    for (const id of accountIds) {
      await db.execute(sql`DELETE FROM item_metrics WHERE owner_user_id = ${id}`);
      await db.execute(sql`DELETE FROM items WHERE created_by = ${id}`);
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    for (const id of orgIds) await db.delete(organization).where(eq(organization.id, id));
  });

  it('an aggregator creating on the person\'s behalf becomes the custodian; the onboarding org stays', async () => {
    const onboardingOrg = await seedOrg();
    const actingOrg = await seedOrg();
    const owner = await seedOwner(onboardingOrg);

    const { itemId } = await createProfile(owner, { actingAggregatorOrgId: actingOrg });

    expect(await custodianOf(itemId)).toBe(actingOrg);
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
    const onboardingOrg = await seedOrg();
    const movedTo = await seedOrg();
    const owner = await seedOwner(onboardingOrg);
    const held = await insertRawItem(owner, onboardingOrg);

    const { itemId: second } = await createProfile(owner);
    expect(await custodianOf(second)).toBe(onboardingOrg);

    // Custody of the newest profile moves; the next profile follows it.
    await db.execute(sql`UPDATE items SET custodian_org_id = ${movedTo} WHERE item_id = ${second}`);
    const { itemId: third } = await createProfile(owner);
    expect(await custodianOf(third)).toBe(movedTo);
    expect(await custodianOf(held)).toBe(onboardingOrg);
  });

  it('a retired profile does not decide the custodian', async () => {
    const retiredOrg = await seedOrg();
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
  });

  it('self sign-up without a default aggregator: no custodian, filled in when the account is tagged later', async (ctx) => {
    if (!ownsPrimaryDefault) ctx.skip();
    const owner = await seedOwner();
    await setPrimaryNominated(false);
    try {
      const { itemId: item_id } = await createProfile(owner);
      expect(await custodianOf(item_id)).toBeNull();

      await setPrimaryNominated(true);
      const { tagged } = await tagOwner(db, owner, primary);
      expect(tagged).toBe(true);
      expect(await custodianOf(item_id)).toBe(primaryDefault);
    } finally {
      await setPrimaryNominated(true);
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
    const orgId = await seedOrg();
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
    const onboardingOrg = await seedOrg();
    const custodianOrg = await seedOrg();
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

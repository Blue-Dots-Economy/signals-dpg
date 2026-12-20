/**
 * #1045 — every profile stores its custodian org, and metrics count by it.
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
const orgIds: string[] = [];
let primary: ResolvedBinding;
let defaultOrg: string;

// A binding no other test nominates: a binding may have only one default.
const ownBinding = { network: `net_${run}`, domain: `dom_${run}` };

const seedOrg = async (defaultForBindings: string[] = []): Promise<string> => {
  const id = `org_${randomUUID()}`;
  await db.insert(organization).values({
    metadata: JSON.stringify({ domains: [ownBinding.domain] }),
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

const tagOwner = (exec: DbOrTx, owner: string) =>
  tagUserWithDefaultAggregator(exec, owner, ownBinding.network, ownBinding.domain, `account:${owner}`);

const createProfile = (owner: string, tagFirst: boolean) =>
  db.transaction(async (tx) => {
    if (tagFirst) await tagOwner(tx, owner);
    return createItemInternal(tx, {
      item_network: primary.network,
      item_domain: primary.domain,
      item_type: primary.item_type,
      item_state: generateMinimalItemState(primary.schema),
      created_by: owner,
      actor: `account:${owner}`,
    });
  });

const insertRawItem = async (owner: string, custodian: string | null): Promise<string> => {
  const inserted = await db.execute<{ item_id: string }>(sql`
    INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, custodian_org_id, lifecycle_status)
    VALUES (${primary.network}, ${primary.domain}, ${primary.item_type}, 'http://x', 'http://x/schema', ${owner}, ${custodian}, 'live')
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
    defaultOrg = await seedOrg([`${ownBinding.network}/${ownBinding.domain}`]);
  });

  afterAll(async () => {
    for (const id of accountIds) {
      await db.execute(sql`DELETE FROM item_metrics WHERE owner_user_id = ${id}`);
      await db.execute(sql`DELETE FROM items WHERE created_by = ${id}`);
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
    for (const id of orgIds) await db.delete(organization).where(eq(organization.id, id));
  });

  it('an account onboarded by an org gets that org as custodian on create', async () => {
    const orgId = await seedOrg();
    const owner = await seedOwner(orgId);

    const { itemId: item_id } = await createProfile(owner, false);

    expect(await custodianOf(item_id)).toBe(orgId);
  });

  it('self sign-up with a default aggregator: custodian is the org tagging just set', async () => {
    const owner = await seedOwner();

    const { itemId: item_id } = await createProfile(owner, true);

    expect((await findAccountById(owner))?.onboardedByOrgId).toBe(defaultOrg);
    expect(await custodianOf(item_id)).toBe(defaultOrg);
  });

  it('self sign-up without a default aggregator: no custodian, filled in when the account is tagged later', async () => {
    const owner = await seedOwner();
    const { itemId: item_id } = await createProfile(owner, false);
    expect(await custodianOf(item_id)).toBeNull();

    const { tagged } = await tagOwner(db, owner);
    expect(tagged).toBe(true);
    expect(await custodianOf(item_id)).toBe(defaultOrg);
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

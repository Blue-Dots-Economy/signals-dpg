import { afterAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '@api/db/postgres/drizzle_config';
import { ensureItemPartition } from '@dpg/database';
import { resolveBindings } from '@/routes/v1/__tests__/integration_helpers';
import { attachVerification } from '@/services/verification/attach';
import { recompute_aggregator_domain_metrics } from '@/services/metrics/recompute';
import { organization } from '@api/db/postgres/schema/auth';
import { users } from '@api/db/postgres/schema';
import { claimAppFirstLogin, APP_FIRST_LOGIN_TAG } from '@/services/auth/app_first_login';
import { tagUserWithDefaultAggregator } from '@/services/aggregator/default_aggregator';
import { appendUserDomain } from '@/services/items/single_domain_lock';
import { deleteAccount, findAccountById, updateAccount } from '../account_store';
import { seedAccount } from './seed_account';

const run = randomUUID().slice(0, 8);
const accountIds: string[] = [];
const orgIds: string[] = [];

const account = async (): Promise<string> => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'participant' });
  accountIds.push(id);
  return id;
};

afterAll(async () => {
  // Owned items block the account delete (foreign key), so they go first.
  for (const id of accountIds) {
    await db.execute(sql`DELETE FROM item_metrics WHERE owner_user_id = ${id}`);
    await db.execute(sql`DELETE FROM items WHERE created_by = ${id}`);
  }
  await Promise.all(accountIds.map((id) => deleteAccount(id)));
  for (const id of orgIds) await db.delete(organization).where(eq(organization.id, id));
});

describe('account columns on users (integration)', () => {
  it('default-aggregator tagging writes onboarded_by_org_id on users', async () => {
    const orgId = `org_${randomUUID()}`;
    const binding = `net_${run}/dom_${run}`;
    await db.insert(organization).values({
      id: orgId,
      name: `default agg ${run}`,
      slug: `default-agg-${run}`,
      createdAt: new Date(),
      type: 'aggregator',
      metadata: JSON.stringify({ domains: [`dom_${run}`] }),
      defaultForBindings: [binding],
    });
    orgIds.push(orgId);
    const id = await account();
    const before = await findAccountById(id);

    const first = await tagUserWithDefaultAggregator(db, id, `net_${run}`, `dom_${run}`, `account:${id}`);
    const after = await findAccountById(id);

    expect(first.tagged).toBe(true);
    expect(after?.onboardedByOrgId).toBe(orgId);
    expect(after?.onboardedByDefault).toBe(true);
    expect(after?.onboardedVia).toBe('self');
    expect(after?.onboardedAt).toBeInstanceOf(Date);
    expect(after?.updatedBy).toBe(`account:${id}`);
    expect(after?.version).toBe((before?.version ?? 0) + 1);

    // Write-once: a second call changes nothing and bumps no version.
    const second = await tagUserWithDefaultAggregator(db, id, `net_${run}`, `dom_${run}`, `account:${id}`);
    expect(second.tagged).toBe(false);
    expect((await findAccountById(id))?.version).toBe(after?.version);
  });

  it('claimAppFirstLogin sets the tag once on users', async () => {
    const id = await account();
    const before = await findAccountById(id);

    expect(await claimAppFirstLogin(id)).toBe(true);
    const after = await findAccountById(id);
    expect(after?.tags).toHaveProperty(APP_FIRST_LOGIN_TAG);
    expect(after?.updatedBy).toBe(`account:${id}`);
    expect(after?.version).toBe((before?.version ?? 0) + 1);

    expect(await claimAppFirstLogin(id)).toBe(false);
    const again = await findAccountById(id);
    expect(again?.tags).toEqual(after?.tags);
    expect(again?.version).toBe(after?.version);
  });

  it('appendUserDomain adds each domain once and bumps the version per change', async () => {
    const id = await account();
    const before = await findAccountById(id);

    expect(await appendUserDomain(db, id, 'seeker', `account:${id}`)).toEqual(['seeker']);
    const after = await findAccountById(id);
    expect(after?.updatedBy).toBe(`account:${id}`);
    expect(after?.version).toBe((before?.version ?? 0) + 1);

    expect(await appendUserDomain(db, id, 'provider', `account:${id}`)).toEqual(['seeker', 'provider']);
    expect(await appendUserDomain(db, id, 'seeker', `account:${id}`)).toEqual(['seeker', 'provider']);
    const [row] = await db.select({ version: users.version }).from(users).where(eq(users.id, id));
    expect(row?.version).toBe((after?.version ?? 0) + 1);
  });

  it('appendUserDomain returns null for a missing account', async () => {
    expect(await appendUserDomain(db, randomUUID(), 'seeker', 'service:integration-test')).toBeNull();
  });

  // `items.created_by` is text while `users.id` is uuid: these run the real joins.
  describe('joins between users and items.created_by', () => {
    const seedOwnedItem = async (): Promise<{ orgId: string; ownerId: string; itemId: string; network: string; domain: string }> => {
      const { primary } = await resolveBindings();
      const orgId = `org_${randomUUID()}`;
      await db.insert(organization).values({
        id: orgId,
        name: `join org ${run}`,
        slug: `join-org-${run}-${orgIds.length}`,
        createdAt: new Date(),
        type: 'aggregator',
      });
      orgIds.push(orgId);
      const ownerId = await account();
      await updateAccount(ownerId, { onboardedByOrgId: orgId }, 'service:integration-test');
      await ensureItemPartition(db, primary.network, primary.domain);
      const inserted = await db.execute(sql`
        INSERT INTO items (item_network, item_domain, item_type, item_instance_url, item_schema_url, created_by, custodian_org_id, lifecycle_status)
        VALUES (${primary.network}, ${primary.domain}, ${primary.item_type}, 'http://x', 'http://x/schema', ${ownerId}, ${orgId}, 'live')
        RETURNING item_id
      `);
      const itemId = String(inserted.rows[0]?.item_id);
      return { orgId, ownerId, itemId, network: primary.network, domain: primary.domain };
    };

    it('metrics recompute finds an item through its custodian', async () => {
      const seeded = await seedOwnedItem();
      const result = await recompute_aggregator_domain_metrics(seeded.orgId, seeded.domain);
      expect(result.processed).toBe(1);
      await db.execute(sql`DELETE FROM item_metrics WHERE item_id = ${seeded.itemId}`);
    });

    it('verification attach resolves the item owner instead of failing on the join', async () => {
      const seeded = await seedOwnedItem();
      const outcome = await attachVerification({
        actor: 'account:test',
        actingOrgId: seeded.orgId,
        itemId: seeded.itemId,
        source: 'individual',
        uploadId: null,
        signedRecord: {},
      });
      // The profile is found and owned by the acting org; the empty record is what is refused.
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(['INVALID_RECORD', 'VERIFICATION_NOT_ENABLED']).toContain(outcome.error);
    });
  });
});

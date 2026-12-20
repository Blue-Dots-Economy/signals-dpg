import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '@api/db/postgres/drizzle_config';
import { organization } from '@api/db/postgres/schema/auth';
import { users } from '@api/db/postgres/schema';
import { claimAppFirstLogin, APP_FIRST_LOGIN_TAG } from '@/services/auth/app_first_login';
import { tagUserWithDefaultAggregator } from '@/services/aggregator/default_aggregator';
import { claimDomain, readLockedDomains } from '@/services/items/single_domain_lock';
import { deleteAccount, findAccountById } from '../account_store';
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

  it('claimDomain records the domain once and bumps the version', async () => {
    const id = await account();
    const before = await findAccountById(id);

    expect(await claimDomain(db, id, 'seeker', `account:${id}`)).toBe(true);
    const after = await findAccountById(id);
    expect(after?.domains).toEqual(['seeker']);
    expect(after?.updatedBy).toBe(`account:${id}`);
    expect(after?.version).toBe((before?.version ?? 0) + 1);

    expect(await claimDomain(db, id, 'provider', `account:${id}`)).toBe(false);
    expect(await readLockedDomains(db, id)).toEqual(['seeker']);
    const [row] = await db.select({ version: users.version }).from(users).where(eq(users.id, id));
    expect(row?.version).toBe(after?.version);
  });
});

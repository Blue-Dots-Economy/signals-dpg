/**
 * #1048 — the service principal comes from the verified credential, never from
 * the header alone.
 *
 * Run:
 *   docker compose up -d db redis
 *   pnpm --filter api test:integration src/utils/__tests__/service_principal.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { member, organization } from '@api/db/postgres/schema/auth';
import { deleteAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { resolveServicePrincipal } from '../service_principal';

const pg_url = process.env.POSTGRES_URL ?? process.env.POSTGRES_USER;
const describeIf = pg_url ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const orgIds: string[] = [];
const accountIds: string[] = [];

const seedServiceOrg = async (slug: string, userId: string, role = 'service') => {
  const id = `org_${randomUUID()}`;
  await db.insert(organization).values({ id, name: slug, slug, createdAt: new Date(), type: 'network_service' });
  orgIds.push(id);
  await db.insert(member).values({ id: `mem_${randomUUID()}`, organizationId: id, userId, role, createdAt: new Date() });
};

const seedUser = async () => {
  const id = randomUUID();
  await seedAccount(id, { accountType: 'service' });
  accountIds.push(id);
  return id;
};

/** An x-api-key header alone sets neither field: only the auth middleware's verification does. */
const fakeRequest = (fields: Pick<FastifyRequest, 'service_client_id' | 'api_key_user_id'>) => fields;

describeIf('resolveServicePrincipal (integration)', () => {
  afterAll(async () => {
    if (orgIds.length > 0) {
      await db.delete(member).where(inArray(member.organizationId, orgIds));
      await db.delete(organization).where(inArray(organization.id, orgIds));
    }
    await Promise.all(accountIds.map((id) => deleteAccount(id)));
  });

  it('a Keycloak service token is its client id', async () => {
    expect(await resolveServicePrincipal(fakeRequest({ service_client_id: 'aggregator-dpg' }))).toBe('aggregator-dpg');
  });

  it('a verified key is the slug of its owner’s service org', async () => {
    const owner = await seedUser();
    await seedServiceOrg(`agg-dpg-${run}`, owner);
    expect(await resolveServicePrincipal(fakeRequest({ api_key_user_id: owner }))).toBe(`agg-dpg-${run}`);
  });

  it('a key header with no verified owner (nothing set), or an owner that is not a service member, is nobody', async () => {
    expect(await resolveServicePrincipal(fakeRequest({}))).toBeNull();
    const participant = await seedUser();
    await seedServiceOrg(`plain-${run}`, participant, 'member');
    expect(await resolveServicePrincipal(fakeRequest({ api_key_user_id: participant }))).toBeNull();
  });

  it('a key owner that is the service member of two orgs is ambiguous, so nobody', async () => {
    const owner = await seedUser();
    await seedServiceOrg(`two-a-${run}`, owner);
    await seedServiceOrg(`two-b-${run}`, owner);
    expect(await resolveServicePrincipal(fakeRequest({ api_key_user_id: owner }))).toBeNull();
    expect(await db.select().from(member).where(eq(member.userId, owner))).toHaveLength(2);
  });
});

/**
 * Ledger reads and writes against a real database: a version bump records a
 * new row, the latest row per key wins, and a withdrawal takes consent away.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { isolateSchemaCache } from '@/routes/v1/__tests__/isolated_schema_cache';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

const cache = isolateSchemaCache('consent-ledger');
const { db } = await import('@api/db/postgres/drizzle_config');
const { consent_record, users } = await import('@api/db/postgres/schema');
const { seedAccount } = await import('@/services/accounts/__tests__/seed_account');
const { recordConsent, latestConsent, isConsentHeld } = await import('../ledger');
const { hasAcceptedTermsAndPrivacy } = await import('@/services/consent_acceptance');

const accountIds: string[] = [];

async function account(): Promise<string> {
  const id = randomUUID();
  await seedAccount(id);
  accountIds.push(id);
  return id;
}

const termsRow = (userId: string, documentVersion: number, decision: 'given' | 'withdrawn' = 'given') => ({
  level: 'user',
  consentCategory: 'terms',
  userId,
  network: 'blue_dot',
  documentVersion,
  source: 'signup',
  acceptedAt: new Date(),
  decision,
});

beforeAll(async () => {
  await cache.warm();
});

afterAll(async () => {
  // The push-built test database has no insert-only trigger, so cleanup can delete.
  if (accountIds.length > 0) {
    await deleteConsentRecords(inArray(consent_record.userId, accountIds));
    await db.delete(users).where(inArray(users.id, accountIds));
  }
  cache.cleanup();
});

describe('consent ledger', () => {
  it('records the actor and channel from the context', async () => {
    const userId = await account();
    const [row] = await recordConsent(db, [termsRow(userId, 1)], {
      actor: `account:${userId}`,
      channel: 'self',
      idempotencyKey: 'k-1',
    });
    expect(row).toMatchObject({
      decision: 'given',
      givenBy: 'self',
      actorAccountId: userId,
      actorClientId: null,
      channel: 'self',
      idempotencyKey: 'k-1',
    });
  });

  it('re-records after a version bump; the latest row per key wins', async () => {
    const userId = await account();
    await recordConsent(db, [termsRow(userId, 1)], { actor: 'service:test' });
    await recordConsent(db, [termsRow(userId, 2)], { actor: 'service:test' });
    const latest = await latestConsent(db, { accountId: userId, itemId: null, network: 'blue_dot', category: 'terms' });
    expect(latest?.documentVersion).toBe(2);
    expect(latest?.actorClientId).toBe('test');
  });

  it('a withdrawal is a newer row that takes consent away until given again', async () => {
    const userId = await account();
    const key = { accountId: userId, itemId: null, network: 'blue_dot', category: 'terms' } as const;
    await recordConsent(db, [termsRow(userId, 1), { ...termsRow(userId, 1), consentCategory: 'privacy' }]);
    expect(await isConsentHeld(db, key)).toBe(true);
    expect(await hasAcceptedTermsAndPrivacy(db, userId, 'blue_dot')).toBe(true);

    await recordConsent(db, [termsRow(userId, 1, 'withdrawn')]);
    expect(await isConsentHeld(db, key)).toBe(false);
    expect(await hasAcceptedTermsAndPrivacy(db, userId, 'blue_dot')).toBe(false);

    await recordConsent(db, [termsRow(userId, 1)]);
    expect(await isConsentHeld(db, key)).toBe(true);
  });

  it('keeps two guardian profile_creation rows for one item (no unique index)', async () => {
    const userId = await account();
    const itemId = randomUUID();
    const row = {
      level: 'item',
      consentCategory: 'profile_creation',
      userId,
      itemId,
      network: 'blue_dot',
      documentVersion: 1,
      source: 'guardian',
      acceptedAt: new Date(),
    };
    await recordConsent(db, [row]);
    await recordConsent(db, [{ ...row, documentVersion: 2 }]);
    const latest = await latestConsent(db, { itemId, category: 'profile_creation', givenBy: 'guardian' });
    expect(latest?.documentVersion).toBe(2);
  });
});

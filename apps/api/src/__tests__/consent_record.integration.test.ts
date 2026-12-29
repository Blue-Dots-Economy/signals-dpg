import { describe, it, expect, afterEach } from 'vitest';
import { db } from '@api/db/postgres/drizzle_config';
import { consent_record } from '@api/db/postgres/schema';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { deleteAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';
import { deleteConsentRecords } from '@/services/consent/__tests__/consent_ledger_access';

describe('consent_record table', () => {
  let insertedUserId: string | undefined;

  afterEach(async () => {
    if (insertedUserId !== undefined) {
      await deleteConsentRecords(eq(consent_record.userId, insertedUserId));
      await deleteAccount(insertedUserId);
      insertedUserId = undefined;
    }
  });

  it('inserts and reads a user-level row', async () => {
    const userId = randomUUID();
    await seedAccount(userId, { accountType: 'participant' });
    insertedUserId = userId;
    await db.insert(consent_record).values({
      level: 'user',
      consentCategory: 'terms',
      userId,
      network: 'blue_dot',
      documentVersion: 1,
      source: 'signup',
      acceptedAt: new Date(),
    });
    const rows = await db
      .select()
      .from(consent_record)
      .where(eq(consent_record.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].consentCategory).toBe('terms');
    expect(rows[0].seq).toBeGreaterThan(0);
  });
});

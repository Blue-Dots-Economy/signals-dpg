import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '@api/db/postgres/drizzle_config';
import { minor_guardian } from '@api/db/postgres/schema';
import {
  getMinorGuardian,
  upsertGuardianDetails,
  getGuardianContactPlaintext,
  setGuardianVerified,
} from '@/services/minor_guardian_repo';
import { deleteAccount } from '@/services/accounts/account_store';
import { seedAccount } from '@/services/accounts/__tests__/seed_account';

const uid = randomUUID();

beforeAll(async () => {
  await seedAccount(uid, { accountType: 'participant' });
});

afterAll(async () => {
  await db.delete(minor_guardian).where(eq(minor_guardian.userId, uid));
  await deleteAccount(uid);
});

describe('minor_guardian_repo (integration)', () => {
  it('stores guardian details encrypted, decrypts contact, and flips verified', async () => {
    await upsertGuardianDetails(uid, {
      guardianName: 'Parent Name',
      guardianEmail: 'parent@x.co',
    });
    // stored ciphertext is not the plaintext
    const [raw] = await db
      .select({ c: minor_guardian.guardianContact })
      .from(minor_guardian)
      .where(eq(minor_guardian.userId, uid));
    expect(raw.c).not.toBe('parent@x.co');
    // decrypts back
    expect(await getGuardianContactPlaintext(uid)).toEqual({ contact: 'parent@x.co', contactType: 'email' });
    // verify flip
    await setGuardianVerified(uid);
    expect((await getMinorGuardian(uid))?.guardianVerified).toBe(true);
  });
});

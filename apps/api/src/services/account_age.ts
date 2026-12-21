import { db } from '@api/db/postgres/drizzle_config';
import { findAccountById, updateAccount } from '@/services/accounts/account_store';
import type { DbOrTx } from '@/services/db_types';

/** The account's stored age (years, snapshot at registration), or null. */
export async function getAccountAge(userId: string, exec: DbOrTx = db): Promise<number | null> {
  const account = await findAccountById(userId, exec);
  return account?.age ?? null;
}

/** Stores the account's age; only the account holder records their own age, so they are the audit actor. */
export async function setAccountAge(userId: string, age: number, exec: DbOrTx = db): Promise<void> {
  await updateAccount(userId, { age }, `account:${userId}`, exec);
}

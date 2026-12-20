import { createAccount, type AccountPatch } from '@/services/accounts/account_store';

export interface SeedAccountOptions {
  /** `service` needs no contact; a `participant` is given a unique email unless `email` is set. */
  accountType?: 'participant' | 'service';
  name?: string;
  email?: string;
  account?: AccountPatch;
}

/** Inserts an account for an integration test and throws if the store refuses it. */
export async function seedAccount(id: string, options: SeedAccountOptions = {}): Promise<void> {
  const accountType = options.accountType ?? 'service';
  const result = await createAccount({
    id,
    accountType,
    subject: `sub-${id}`,
    name: options.name ?? `seeded-${id}`,
    email: accountType === 'participant' ? (options.email ?? `seed-${id}@signals.local`) : null,
    emailVerified: accountType === 'participant',
    phone: null,
    phoneVerified: false,
    actor: 'service:integration-test',
    account: options.account,
  });
  if (!result.ok) throw new Error(`account seed failed: ${result.code}`);
}

/**
 * The one place a local account is created, shared by first-login
 * provisioning (`provisioning.ts`) and admin onboarding
 * (`routes/v1/admin/participant.ts`) so the identity and conflict handling
 * cannot drift between them.
 *
 * It writes `contact`, `users` and `user_identities` through the account store.
 * No password or synthesised email is written: a phone-only participant has no
 * email.
 */

import type { FastifyBaseLogger } from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import {
  createAccount,
  findAccountBySubject,
  type AccountRow,
  type NewAccount,
} from '@/services/accounts/account_store';
import type { DbOrTx } from '@/services/db_types';

/** A bare UUID, the shape Keycloak ids take. An invariant check, not a conversion. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LocalUserInsert {
  /**
   * The account's primary key and its Keycloak `sub`. Must be a bare UUID:
   * `items.created_by` and every `*_owner` column key on it, and a prefixed id
   * (the `usr_` form `seed_service_users.ts` uses for service accounts) could
   * never be a Keycloak subject.
   */
  id: string;
  name: string;
  email: string | null;
  emailVerified: boolean;
  phoneNumber: string | null;
  phoneNumberVerified: boolean;
  /** Defaults to `participant`. */
  accountType?: NewAccount['accountType'];
  /** Recorded as `created_by` / `updated_by`: `account:<uuid>` or `service:<client_id>`. */
  actor: string;
  /**
   * Account columns the caller owns. First-login provisioning sets the consent
   * booleans here; admin onboarding supplies onboarding attribution, age and
   * domains and leaves the consent booleans alone, because consent lives in the
   * ledger.
   */
  extra?: NewAccount['account'];
}

export type LocalUserWriteResult =
  | { ok: true; created: true; id: string }
  /**
   * A concurrent caller won the race and the account already existed. The row
   * it wrote is returned so the caller can answer from it rather than
   * re-reading.
   */
  | { ok: true; created: false; id: string; existing: AccountRow }
  | {
      ok: false;
      code: 'IDENTITY_CONFLICT' | 'CONTACT_REQUIRED' | 'USER_WRITE_FAILED';
      message: string;
    };

/**
 * Create the account, its contact row and its sign-in identity.
 *
 * @param exec - Transaction handle, when the insert must roll back with adjacent
 *   work. Defaults to the shared `db`.
 * @returns `created: true` on a fresh insert; `created: false` plus the winning
 *   row when a concurrent caller created the same sign-in identity first;
 *   `IDENTITY_CONFLICT` when the phone or email belongs to a different account;
 *   `CONTACT_REQUIRED` when a participant has neither; `USER_WRITE_FAILED`
 *   otherwise. Never throws for an expected failure.
 */
export async function insertLocalUser(
  input: LocalUserInsert,
  log: FastifyBaseLogger,
  exec: DbOrTx = db,
): Promise<LocalUserWriteResult> {
  if (!UUID_RE.test(input.id)) {
    // An account whose id cannot be a Keycloak subject could never log in.
    log.error(
      { user_id: input.id },
      'user_writer: refusing to create an account whose id is not a bare UUID',
    );
    return {
      ok: false,
      code: 'USER_WRITE_FAILED',
      message: 'The user id must be a bare UUID to serve as the Keycloak subject',
    };
  }

  try {
    const created = await createAccount(
      {
        id: input.id,
        accountType: input.accountType ?? 'participant',
        subject: input.id,
        name: input.name,
        email: input.email,
        emailVerified: input.emailVerified,
        phone: input.phoneNumber,
        phoneVerified: input.phoneNumberVerified,
        actor: input.actor,
        account: { role: 'user', ...input.extra },
      },
      exec,
    );

    if (created.ok) return { ok: true, created: true, id: input.id };
    if (created.code === 'CONTACT_REQUIRED') return created;

    // The conflict is either this same sign-in identity created concurrently
    // or a phone/email held by someone else. Never merge or re-key: that would
    // repoint domain data.
    const existing = await findAccountBySubject(input.id, exec);
    if (existing) {
      log.warn({ user_id: input.id }, 'user_writer: concurrent create, using the existing account');
      return { ok: true, created: false, id: existing.id, existing };
    }
    return {
      ok: false,
      code: 'IDENTITY_CONFLICT',
      message: 'This email or phone number is already registered under a different account.',
    };
  } catch (err) {
    log.error({ err, user_id: input.id }, 'user_writer: failed to create the account');
    return {
      ok: false,
      code: 'USER_WRITE_FAILED',
      message: 'Could not create the local user record',
    };
  }
}

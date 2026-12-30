/**
 * Gives a person newly named on a profile an account they can sign in with
 * straight away (#1240), the way bulk onboarding does: the local account on the
 * named contact, so the link grants access with no further step, then the
 * Keycloak identity. No consent is recorded: the person accepts the terms at
 * their first sign-in, as a bulk-uploaded person does. Created server-side, so
 * it does not depend on self sign-up being open.
 *
 * Runs after the profile write commits and never throws: a failure here is
 * logged and leaves the link as it was before this feature.
 */
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { items } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { deleteAccount, readContactForAccount } from '@/services/accounts/account_store';
import { createParticipantKeycloakIdentity } from '@/services/auth/participant_identity';
import { insertLocalUser } from '@/services/auth/user_writer';
import type { AddedContactLink } from '@/services/items/profile_contacts';

/** `users.onboarded_via` for an account created because a profile named it. */
export const NAMED_CONTACT_CHANNEL = 'named_contact';

export interface NamedContactAccountsInput {
  itemId: string;
  network: string;
  domain: string;
  contacts: readonly AddedContactLink[];
}

interface ProfileFacts {
  ownerId: string;
  custodianOrgId: string | null;
  custodianCoordinatorId: string | null;
}

/** The profile's owner and custodian, or null when named contacts get no access to it. */
async function readProfile(input: NamedContactAccountsInput): Promise<ProfileFacts | null> {
  const [row] = await db
    .select({
      ownerId: items.created_by,
      custodianOrgId: items.custodian_org_id,
      custodianCoordinatorId: items.custodian_coordinator_id,
      birthYear: items.subject_birth_year,
      status: items.lifecycle_status,
    })
    .from(items)
    .where(and(eq(items.item_network, input.network), eq(items.item_domain, input.domain), eq(items.item_id, input.itemId)))
    .limit(1);
  if (!row || row.birthYear !== null || row.status === 'retired') return null;
  return { ownerId: row.ownerId, custodianOrgId: row.custodianOrgId, custodianCoordinatorId: row.custodianCoordinatorId };
}

async function createAccountForContact(
  link: AddedContactLink,
  profile: ProfileFacts,
  input: NamedContactAccountsInput,
  log: FastifyBaseLogger,
): Promise<void> {
  const logFields = { item_id: input.itemId, role: link.role };
  const stored = await readContactForAccount(link.contactId, link);
  if (!stored || stored.hasAccount) return;

  const userId = randomUUID();
  // Blank when the domain names no name field; Keycloak asks for none.
  const name = link.name ?? '';
  const written = await insertLocalUser(
    {
      id: userId,
      name,
      // The contact's own values, so the account lands on this contact unchanged.
      email: stored.email,
      emailVerified: false,
      phoneNumber: stored.phone,
      phoneNumberVerified: false,
      actor: `account:${profile.ownerId}`,
      extra: {
        onboardedByOrgId: profile.custodianOrgId,
        onboardedByCoordinatorId: profile.custodianOrgId === null ? null : profile.custodianCoordinatorId,
        onboardedByDefault: false,
        onboardedVia: NAMED_CONTACT_CHANNEL,
        onboardedAt: new Date(),
        domains: [input.domain],
      },
    },
    log,
  );
  if (!written.ok) {
    // IDENTITY_CONFLICT: a concurrent write or sign-up made the account first.
    log.info({ ...logFields, code: written.code }, 'named contact account not created');
    return;
  }

  // Outside any transaction: the local row is committed before Keycloak is called.
  const identity = await createParticipantKeycloakIdentity({
    userId,
    name,
    email: stored.email,
    phoneNumber: stored.phone,
    log,
  });
  if (identity.ok) {
    log.info({ ...logFields, user_id: userId }, 'named contact account created');
    return;
  }
  // As onboarding does: no local account without a realm identity, so a later
  // sign-up is not blocked. The contact and its link stay.
  try {
    await deleteAccount(userId);
    log.warn(
      { ...logFields, orphan_user_id: userId, identity_error: identity.code },
      'named contact account removed: the Keycloak identity could not be created',
    );
  } catch (err) {
    log.error({ err, orphan_user_id: userId }, 'failed to clean up named contact account, manual cleanup needed');
  }
}

export async function createNamedContactAccounts(input: NamedContactAccountsInput, log: FastifyBaseLogger): Promise<void> {
  if (input.contacts.length === 0) return;
  try {
    const profile = await readProfile(input);
    if (!profile) return;
    const seen = new Set<string>();
    for (const link of input.contacts) {
      if (seen.has(link.contactId)) continue;
      seen.add(link.contactId);
      try {
        await createAccountForContact(link, profile, input, log);
      } catch (err) {
        log.warn({ err, item_id: input.itemId, role: link.role }, 'named contact account failed');
      }
    }
  } catch (err) {
    log.warn({ err, item_id: input.itemId }, 'named contact accounts failed');
  }
}

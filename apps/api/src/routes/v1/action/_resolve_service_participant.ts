import { and, eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { member } from '@api/db/postgres/schema/auth';
import { items } from '@dpg/database';
import { getNetworkConfigById } from '@/network_configs';
import { findAccountById } from '@/services/accounts/account_store';
import { guardianConsentRequired, isMinor } from '@/services/minor';
import type { ActingOrg, Audit } from './_resolve_acting_actor.js';

const SERVICE_ORG_TYPES: ReadonlySet<string> = new Set(['network_service']);

type ResolveErrorCode =
  | 'CANNOT_OVERRIDE_SELF'
  | 'ACTING_ORG_TYPE_NOT_ALLOWED'
  | 'ACTING_ORG_NOT_MEMBER'
  | 'USER_NOT_FOUND';

export type ResolveServiceParticipantResult =
  | { ok: true; user_id: string; is_minor: boolean; age_unknown: boolean; audit: Omit<Audit, 'performed_by_coordinator_id'> }
  | { ok: false; status: 400 | 403 | 404; error: ResolveErrorCode; message: string };

const messages: Record<ResolveErrorCode, string> = {
  CANNOT_OVERRIDE_SELF: 'acting_as_user_id requires an x-acting-org-id header naming a network_service acting org.',
  ACTING_ORG_TYPE_NOT_ALLOWED: 'only a network_service acting org may list or update actions on behalf of a participant.',
  ACTING_ORG_NOT_MEMBER: 'the calling service user is not a member of the org named in x-acting-org-id.',
  USER_NOT_FOUND: 'acting_as_user_id does not resolve to any user.',
};

const fail = (status: 400 | 403 | 404, error: ResolveErrorCode): ResolveServiceParticipantResult => ({
  ok: false,
  status,
  error,
  message: messages[error],
});

/** Resolves the participant a `network_service` org acts for on action fetch and update-status. */
export const resolve_service_participant = async (input: {
  acting_org: ActingOrg | undefined;
  acting_as_user_id: string;
  lookup_participant: (user_id: string) => Promise<{ id: string; age: number | null } | null>;
  is_org_member: (user_id: string, org_id: string) => Promise<boolean>;
}): Promise<ResolveServiceParticipantResult> => {
  const { acting_org, acting_as_user_id, lookup_participant, is_org_member } = input;
  if (!acting_org) return fail(400, 'CANNOT_OVERRIDE_SELF');
  if (!SERVICE_ORG_TYPES.has(acting_org.org_type)) return fail(403, 'ACTING_ORG_TYPE_NOT_ALLOWED');
  if (!(await is_org_member(acting_org.service_user_id, acting_org.org_id))) {
    return fail(403, 'ACTING_ORG_NOT_MEMBER');
  }

  const participant = await lookup_participant(acting_as_user_id);
  if (!participant) return fail(404, 'USER_NOT_FOUND');

  return {
    ok: true,
    // The stored id: the id as typed can differ in letter case.
    user_id: participant.id,
    is_minor: participant.age !== null && isMinor(participant.age),
    age_unknown: participant.age === null,
    audit: {
      performed_by_org_id: acting_org.org_id,
      performed_by_service_user_id: acting_org.service_user_id,
    },
  };
};

export const lookup_participant_age = async (
  user_id: string,
): Promise<{ id: string; age: number | null } | null> => {
  const account = await findAccountById(user_id);
  return account ? { id: account.id, age: account.age } : null;
};

export const is_org_member = async (user_id: string, org_id: string): Promise<boolean> => {
  const [row] = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.userId, user_id), eq(member.organizationId, org_id)))
    .limit(1);
  return row !== undefined;
};

/** Whether profiles in this network domain need a guardian's consent to go live. */
export const is_guardian_domain = async (network: string, domain: string): Promise<boolean> =>
  guardianConsentRequired(await getNetworkConfigById(network), domain);

/** Whether the user holds any profile in a domain that needs a guardian's consent. */
export const holds_guardian_domain_profile = async (user_id: string): Promise<boolean> => {
  const domains = await db
    .selectDistinct({ network: items.item_network, domain: items.item_domain })
    .from(items)
    .where(eq(items.created_by, user_id));
  for (const d of domains) {
    if (await is_guardian_domain(d.network, d.domain)) return true;
  }
  return false;
};

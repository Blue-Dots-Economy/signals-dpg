import { eq } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import { user } from '@api/db/postgres/schema/auth';
import { isMinor } from '@/services/minor';
import type { ActingOrg, Audit } from './_resolve_acting_actor.js';

const SERVICE_ORG_TYPES: ReadonlySet<string> = new Set(['network_service', 'voice']);

type ResolveErrorCode = 'CANNOT_OVERRIDE_SELF' | 'ACTING_ORG_TYPE_NOT_ALLOWED' | 'USER_NOT_FOUND';

export type ResolveServiceParticipantResult =
  | { ok: true; user_id: string; is_minor: boolean; audit: Audit }
  | { ok: false; status: 400 | 403 | 404; error: ResolveErrorCode; message: string };

const messages: Record<ResolveErrorCode, string> = {
  CANNOT_OVERRIDE_SELF: 'acting_as_user_id requires an x-acting-org-id header naming a network_service or voice acting org.',
  ACTING_ORG_TYPE_NOT_ALLOWED: 'only a network_service or voice acting org may list or update actions on behalf of a participant.',
  USER_NOT_FOUND: 'acting_as_user_id does not resolve to any user.',
};

const fail = (status: 400 | 403 | 404, error: ResolveErrorCode): ResolveServiceParticipantResult => ({
  ok: false,
  status,
  error,
  message: messages[error],
});

/** Resolves the participant a `network_service` or `voice` org acts for on action fetch and update-status. */
export const resolve_service_participant = async (input: {
  acting_org: ActingOrg | undefined;
  acting_as_user_id: string;
  lookup_participant: (user_id: string) => Promise<{ age: number | null } | null>;
}): Promise<ResolveServiceParticipantResult> => {
  const { acting_org, acting_as_user_id, lookup_participant } = input;
  if (!acting_org) return fail(400, 'CANNOT_OVERRIDE_SELF');
  if (!SERVICE_ORG_TYPES.has(acting_org.org_type)) return fail(403, 'ACTING_ORG_TYPE_NOT_ALLOWED');

  const participant = await lookup_participant(acting_as_user_id);
  if (!participant) return fail(404, 'USER_NOT_FOUND');

  return {
    ok: true,
    user_id: acting_as_user_id,
    is_minor: participant.age !== null && isMinor(participant.age),
    audit: {
      performed_by_org_id: acting_org.org_id,
      performed_by_service_user_id: acting_org.service_user_id,
    },
  };
};

export const lookup_participant_age = async (
  user_id: string,
): Promise<{ age: number | null } | null> => {
  const [row] = await db.select({ age: user.age }).from(user).where(eq(user.id, user_id)).limit(1);
  return row ?? null;
};

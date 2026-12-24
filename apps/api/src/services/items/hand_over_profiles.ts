/**
 * The profiles a child sign-in is the subject of, and moving them from the
 * guardian to the young adult's own account at 18 (#1110). The account side
 * (child row, new account) is `services/auth/adult_handover.ts`.
 */
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { action_events, item_actions, items } from '@dpg/database';
import { item_metrics, profile_contact } from '@api/db/postgres/schema';
import type { DbOrTx, Tx } from '@/services/db_types';
import { isMinorBirthYear } from '@/services/minor_profile';

export interface SubjectProfile {
  item_id: string;
  item_network: string;
  item_domain: string;
  item_type: string;
  subject_birth_year: number | null;
}

/**
 * The guardian's non-retired profiles whose `subject` link names this child
 * row. Retired profiles stay with the guardian: retire removed their links.
 */
export async function readSubjectProfiles(tx: DbOrTx, identityId: string, guardianId: string): Promise<SubjectProfile[]> {
  return tx
    .select({
      item_id: items.item_id,
      item_network: items.item_network,
      item_domain: items.item_domain,
      item_type: items.item_type,
      subject_birth_year: items.subject_birth_year,
    })
    .from(profile_contact)
    .innerJoin(
      items,
      and(
        eq(items.item_network, profile_contact.itemNetwork),
        eq(items.item_domain, profile_contact.itemDomain),
        eq(items.item_type, profile_contact.itemType),
        eq(items.item_id, profile_contact.itemId),
      ),
    )
    .where(
      and(
        eq(profile_contact.role, 'subject'),
        eq(profile_contact.subjectIdentityId, identityId),
        eq(items.created_by, guardianId),
        ne(items.lifecycle_status, 'retired'),
      ),
    );
}

/**
 * Whether the subject of these profiles is now an adult. Every profile must
 * carry a birth year that is no longer a minor's: no birth year is no
 * evidence of age, and one profile still a minor's keeps all of them with the
 * guardian (they are one person, so the youngest year decides, fail-closed).
 */
export function handoverDue(profiles: SubjectProfile[], now: Date = new Date()): boolean {
  if (profiles.length === 0) return false;
  return profiles.every((p) => p.subject_birth_year !== null && !isMinorBirthYear(p.subject_birth_year, now));
}

/** The young adult's stored age: the youngest birth year's `year - birthYear`, like `users.age` everywhere. */
export function ageFromProfiles(profiles: SubjectProfile[], now: Date = new Date()): number | null {
  const years = profiles.map((p) => p.subject_birth_year).filter((y): y is number => y !== null);
  if (years.length === 0) return null;
  return now.getUTCFullYear() - Math.max(...years);
}

/**
 * Moves the profiles to `newOwnerId`: the owner, the subject birth year
 * (cleared, so the under-18 gates read the owner from now on), the `subject`
 * links (the owner is the subject now), the owner columns of their actions
 * and their events, and their metrics row. Every write is limited to rows
 * the guardian still owns, so a rerun changes nothing.
 */
export async function moveSubjectProfiles(
  tx: Tx,
  input: { profiles: SubjectProfile[]; guardianId: string; newOwnerId: string; actor: string },
): Promise<void> {
  const ids = input.profiles.map((p) => p.item_id);
  if (ids.length === 0) return;
  const networks = [...new Set(input.profiles.map((p) => p.item_network))];

  for (const p of input.profiles) {
    await tx
      .update(items)
      .set({
        created_by: input.newOwnerId,
        subject_birth_year: null,
        updated_at: new Date(),
        updated_by: input.actor,
        version: sql`${items.version} + 1`,
      })
      .where(
        and(
          eq(items.item_network, p.item_network),
          eq(items.item_domain, p.item_domain),
          eq(items.item_type, p.item_type),
          eq(items.item_id, p.item_id),
          eq(items.created_by, input.guardianId),
        ),
      );
  }

  await tx
    .delete(profile_contact)
    .where(
      and(
        eq(profile_contact.role, 'subject'),
        inArray(profile_contact.itemId, ids),
        inArray(profile_contact.itemNetwork, networks),
      ),
    );

  // `updated_at` is left alone: My Actions orders by it, and the action did not change.
  await tx
    .update(item_actions)
    .set({
      source_item_owner: sql`CASE WHEN ${item_actions.source_item_owner} = ${input.guardianId} AND ${inArray(item_actions.source_item_id, ids)} THEN ${input.newOwnerId}::uuid ELSE ${item_actions.source_item_owner} END`,
      target_item_owner: sql`CASE WHEN ${item_actions.target_item_owner} = ${input.guardianId} AND ${inArray(item_actions.target_item_id, ids)} THEN ${input.newOwnerId}::uuid ELSE ${item_actions.target_item_owner} END`,
      updated_by: input.actor,
      version: sql`${item_actions.version} + 1`,
    })
    .where(
      or(
        and(eq(item_actions.source_item_owner, input.guardianId), inArray(item_actions.source_item_id, ids)),
        and(eq(item_actions.target_item_owner, input.guardianId), inArray(item_actions.target_item_id, ids)),
      ),
    );

  // Their past events too: `GET /event/fetch` lists events by these owner columns.
  await tx
    .update(action_events)
    .set({
      source_item_owner: sql`CASE WHEN ${action_events.source_item_owner} = ${input.guardianId} AND ${inArray(action_events.source_item_id, ids)} THEN ${input.newOwnerId}::uuid ELSE ${action_events.source_item_owner} END`,
      target_item_owner: sql`CASE WHEN ${action_events.target_item_owner} = ${input.guardianId} AND ${inArray(action_events.target_item_id, ids)} THEN ${input.newOwnerId}::uuid ELSE ${action_events.target_item_owner} END`,
    })
    .where(
      or(
        and(eq(action_events.source_item_owner, input.guardianId), inArray(action_events.source_item_id, ids)),
        and(eq(action_events.target_item_owner, input.guardianId), inArray(action_events.target_item_id, ids)),
      ),
    );

  await tx
    .update(item_metrics)
    .set({ ownerUserId: input.newOwnerId })
    .where(and(inArray(item_metrics.itemId, ids), eq(item_metrics.ownerUserId, input.guardianId)));
}

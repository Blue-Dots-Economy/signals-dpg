/**
 * Hand a minor's profiles to the young adult (#1110). When a child sign-in is
 * used after the subject is no longer a minor (every profile's birth year says
 * so), the child row becomes an account of its own on the child's contact,
 * the profiles move to it with their actions and metrics, the subject birth
 * year is cleared (so the under-18 gates read the new owner's age) and the
 * guardian is told.
 *
 * Nothing else moves: consents are not copied (the young adult accepts their
 * own), lifecycle and custodian stay as they were. A child on a contact shared
 * with the guardian has no contact of their own to hold an account, so their
 * profiles stay with the guardian until that is solved.
 */
import type { FastifyBaseLogger } from 'fastify';
import { sql } from 'drizzle-orm';
import { db } from '@api/db/postgres/drizzle_config';
import {
  findAccountBySubject,
  findIdentityForSubject,
  promoteChildToAccount,
  readContact,
  readIdentityLabel,
} from '@/services/accounts/account_store';
import type { IdentityRow } from '@/services/accounts/account_store';
import {
  ageFromProfiles,
  handoverDue,
  moveSubjectProfiles,
  readSubjectProfiles,
} from '@/services/items/hand_over_profiles';
import type { SubjectProfile } from '@/services/items/hand_over_profiles';
import { notifyGuardianOfHandover } from '@/notifications/notify_handover';
import { invalidateItemFetchCache } from '@/utils/item_fetch_cache_invalidate';
import { publishItemEvents } from '@/utils/publish_item_event';

export type HandoverResult =
  /** Not a child row, still a minor, or nothing to hand over. */
  | { kind: 'none' }
  /** Due, but the child's contact or sign-in already holds an account. */
  | { kind: 'contact_taken' }
  /** This child row was already handed over (or removed) by another request. */
  | { kind: 'gone' }
  | { kind: 'handed_over'; row: IdentityRow; guardianId: string; profiles: SubjectProfile[] };

type Planned =
  | { kind: 'none' }
  | { kind: 'gone' }
  | { kind: 'contact_taken' }
  | { kind: 'handed_over'; row: IdentityRow; guardianId: string; profiles: SubjectProfile[]; childName: string | null };

/**
 * Runs the handover for this child row when it is due. Idempotent: the child
 * row is gone afterwards, so a second sign-in binds the new owner row and
 * never reaches here; a concurrent one waits on the lock, finds no row and
 * gets `gone`.
 */
export async function handOverIfAdult(
  row: IdentityRow,
  sub: string,
  log: FastifyBaseLogger,
  now: Date = new Date(),
): Promise<HandoverResult> {
  if (row.role !== 'child' || row.subjectContactId === null) return { kind: 'none' };
  // Runs on every child-session request: a plain read first, the lock only once it is due.
  const subjectProfiles = await readSubjectProfiles(db, row.id, row.userId);
  if (!handoverDue(subjectProfiles, now)) {
    // No profiles left can mean another request just handed this row over.
    if (subjectProfiles.length === 0 && !(await findIdentityForSubject(row.id, sub))) return { kind: 'gone' };
    return { kind: 'none' };
  }
  // On a shared contact the child signs in with the guardian's own sign-in,
  // which already has an owner row: there is no sign-in to hand over to.
  if (await findAccountBySubject(sub)) return { kind: 'none' };
  const contactId = row.subjectContactId;

  const planned: Planned = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`adult-handover:${row.id}`}))`);
    const current = await findIdentityForSubject(row.id, sub, tx);
    if (!current) return { kind: 'gone' };
    if (current.role !== 'child') return { kind: 'none' };

    const guardianId = current.userId;
    const profiles = await readSubjectProfiles(tx, current.id, guardianId);
    if (!handoverDue(profiles, now)) return { kind: 'none' };

    const childName = await readIdentityLabel(current.id, tx);
    const actor = `account:${sub}`;
    const promoted = await promoteChildToAccount(
      {
        identityId: current.id,
        subject: sub,
        contactId,
        name: childName,
        age: ageFromProfiles(profiles, now),
        domains: [...new Set(profiles.map((p) => p.item_domain))],
        actor,
      },
      tx,
    );
    if (!promoted.ok) return { kind: 'contact_taken' };

    await moveSubjectProfiles(tx, { profiles, guardianId, newOwnerId: promoted.row.userId, actor });
    return { kind: 'handed_over', row: promoted.row, guardianId, profiles, childName };
  });

  if (planned.kind === 'contact_taken') {
    log.warn({ identity_id: row.id }, 'adult handover: due, but the child contact or sign-in already has an account');
    return planned;
  }
  if (planned.kind === 'none' || planned.kind === 'gone') return planned;

  log.info(
    { identity_id: row.id, guardian_id: planned.guardianId, account_id: planned.row.userId, profiles: planned.profiles.length },
    'adult handover: profiles moved to the young adult',
  );
  await afterCommit(planned, log);
  return { kind: 'handed_over', row: planned.row, guardianId: planned.guardianId, profiles: planned.profiles };
}

async function afterCommit(
  planned: Extract<Planned, { kind: 'handed_over' }>,
  log: FastifyBaseLogger,
): Promise<void> {
  const { profiles } = planned;
  // Search and the item-fetch caches still name the old owner; both are best effort.
  await publishItemEvents(
    profiles.map((p) => ({ item_id: p.item_id, item_network: p.item_network, item_domain: p.item_domain, item_type: p.item_type })),
    'upsert',
    log,
  );
  const scopes = new Map(profiles.map((p) => [`${p.item_network}/${p.item_domain}`, p]));
  await Promise.all(
    [...scopes.values()].map((p) =>
      invalidateItemFetchCache(p.item_network, p.item_domain).catch((err: unknown) =>
        log.warn({ err }, 'adult handover: item-fetch cache sweep failed'),
      ),
    ),
  );

  try {
    const guardian = await readContact(planned.guardianId);
    if (!guardian) return;
    await notifyGuardianOfHandover(
      {
        identityId: planned.row.id,
        childName: planned.childName,
        domain: profiles[0]?.item_domain ?? null,
        profileCount: profiles.length,
        guardian: { email: guardian.email, phone: guardian.phone, phoneVerified: guardian.phoneVerified },
      },
      log,
    );
  } catch (err) {
    log.error({ err, guardian_id: planned.guardianId }, 'adult handover: guardian notice failed');
  }
}

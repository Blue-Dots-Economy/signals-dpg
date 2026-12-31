import { and, eq, sql } from 'drizzle-orm';
import { items } from '@dpg/database';
import type { MoveCustodianBody } from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { item_metrics } from '@api/db/postgres/schema';
import { lockCustody } from '@/services/metrics/custody_lock';

export type MoveCustodianOutcome =
  | { kind: 'not_found' }
  | { kind: 'retired' }
  | { kind: 'unchanged'; from_org_id: string }
  | { kind: 'moved'; from_org_id: string | null; to_org_id: string };

/**
 * Hands one profile to another coordinator, in one transaction.
 *
 * Whether the org and coordinator exist and may receive the profile is
 * aggregator-dpg's decision: it owns both records, Signals holds only the ids.
 *
 * The profile's `item_metrics` row follows it to the new org, so the old org's
 * dashboard, export and staleness check stop seeing it (private fields
 * included) at once. The new org's rows for that domain are marked stale, so its
 * next dashboard or export recomputes and counts the profile with fresh values.
 * The custody lock of both orgs keeps a concurrent recompute from undoing that.
 */
export async function moveCustodian(input: MoveCustodianBody, actor: string): Promise<MoveCustodianOutcome> {
  return db.transaction(async (tx) => {
    const [profile] = await tx
      .select({
        custodian_org_id: items.custodian_org_id,
        custodian_coordinator_id: items.custodian_coordinator_id,
        lifecycle_status: items.lifecycle_status,
      })
      .from(items)
      .where(
        and(
          eq(items.item_network, input.item_network),
          eq(items.item_domain, input.item_domain),
          eq(items.item_type, input.item_type),
          eq(items.item_id, input.item_id),
        ),
      )
      .for('update')
      .limit(1);
    if (!profile) return { kind: 'not_found' };
    if (profile.lifecycle_status === 'retired') return { kind: 'retired' };
    if (profile.custodian_org_id === input.to_org_id && profile.custodian_coordinator_id === input.to_coordinator_id) {
      return { kind: 'unchanged', from_org_id: input.to_org_id };
    }

    // Wait out any recompute of either org, and hold them off until commit, so
    // none writes this profile's metrics row back under the old org.
    const from = profile.custodian_org_id;
    await lockCustody(tx, from === null ? [input.to_org_id] : [from, input.to_org_id], input.item_domain);

    await tx
      .update(items)
      .set({ custodian_org_id: input.to_org_id, custodian_coordinator_id: input.to_coordinator_id, updated_at: new Date(), updated_by: actor, version: sql`${items.version} + 1` })
      .where(
        and(
          eq(items.item_network, input.item_network),
          eq(items.item_domain, input.item_domain),
          eq(items.item_type, input.item_type),
          eq(items.item_id, input.item_id),
        ),
      );

    await tx
      .update(item_metrics)
      .set({ onboardedByOrgId: input.to_org_id, onboardedByCoordinatorId: input.to_coordinator_id })
      .where(eq(item_metrics.itemId, input.item_id));
    await tx
      .update(item_metrics)
      .set({ lastComputedAt: sql`'epoch'::timestamp` })
      .where(
        and(
          eq(item_metrics.onboardedByOrgId, input.to_org_id),
          eq(item_metrics.itemDomain, input.item_domain),
        ),
      );

    return { kind: 'moved', from_org_id: from, to_org_id: input.to_org_id };
  });
}

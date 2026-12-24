import type { ConsentRecord, ConsentRecordCategory } from '@dpg/schemas';
import type { ConsentRow } from './ledger';

const API_CATEGORY: Record<string, ConsentRecordCategory> = {
  terms: 'platform_terms',
  privacy: 'privacy',
  profile_creation: 'profile_creation',
  action: 'action',
  guardian_declaration: 'guardian_declaration',
  adult_declaration: 'adult_declaration',
};

/** Ledger category name for an API one (`platform_terms` is stored as `terms`). */
export const ledgerCategory = (category: ConsentRecordCategory): string =>
  category === 'platform_terms' ? 'terms' : category;

const oneOf = <T extends string>(value: string | null, allowed: readonly T[]): T | null =>
  allowed.find((a) => a === value) ?? null;

function actorOf(row: ConsentRow): string | null {
  if (row.actorAccountId) return `account:${row.actorAccountId}`;
  if (row.actorClientId) return `service:${row.actorClientId}`;
  return null;
}

/** One ledger row as the API returns it. `isCurrent` is computed by the caller. */
export function serialiseConsentRecord(row: ConsentRow, isCurrent: boolean): ConsentRecord {
  return {
    consent_record_id: row.id,
    account_id: row.userId,
    network: row.network,
    brand: row.brand,
    category: API_CATEGORY[row.consentCategory] ?? 'action',
    item_id: row.itemId,
    action_id: row.actionId,
    action_type: row.actionType,
    stage: oneOf(row.actionStage, ['initiate', 'accept'] as const),
    decision: row.decision === 'withdrawn' ? 'withdrawn' : 'given',
    version: row.documentVersion,
    variant: oneOf(row.variant, ['adult', 'u18'] as const),
    given_by: row.givenBy === 'guardian' ? 'guardian' : 'self',
    actor: actorOf(row),
    on_behalf_org_id: row.onBehalfOrgId,
    channel: oneOf(row.channel, ['self', 'link', 'bulk', 'voice'] as const),
    is_current: isCurrent,
    recorded_at: row.createdAt.toISOString(),
  };
}

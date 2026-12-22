import { inArray } from 'drizzle-orm';
import { item_actions } from '@dpg/database';
import { db } from '@api/db/postgres/drizzle_config';
import { isAccountId } from '@/utils/account_id';

export interface ActionSide {
  item_id: string;
  network: string;
  owner: string | null;
}

export interface ActionSides {
  action_id: string;
  action_type: string;
  source: ActionSide;
  target: ActionSide;
}

/** The action rows a status change names: type and both sides. */
export async function readActionSides(actionIds: string[]): Promise<ActionSides[]> {
  const ids = actionIds.filter((id) => isAccountId(id));
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      action_id: item_actions.action_id,
      action_type: item_actions.action_type,
      source_item_id: item_actions.source_item_id,
      source_item_network: item_actions.source_item_network,
      source_item_owner: item_actions.source_item_owner,
      target_item_id: item_actions.target_item_id,
      target_item_network: item_actions.target_item_network,
      target_item_owner: item_actions.target_item_owner,
    })
    .from(item_actions)
    .where(inArray(item_actions.action_id, ids));
  return rows.map((r) => ({
    action_id: r.action_id,
    action_type: r.action_type,
    source: { item_id: r.source_item_id, network: r.source_item_network, owner: r.source_item_owner },
    target: { item_id: r.target_item_id, network: r.target_item_network, owner: r.target_item_owner },
  }));
}


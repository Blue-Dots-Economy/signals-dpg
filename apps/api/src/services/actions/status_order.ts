import type { getActionInteraction } from '@dpg/schemas';
import { BulkItemFailure } from '@/utils/bulk_runner';

type Interaction = Pick<ReturnType<typeof getActionInteraction>, 'event_schema' | 'metric_categories'>;

/** The statuses with which the sender withdraws a request. */
export function cancelStatusesOf(interaction: Interaction): readonly string[] {
  return interaction.metric_categories?.cancel ?? ['cancelled'];
}

/**
 * The statuses the network defines for the interaction: its event schema's list
 * and its `metric_categories`. `null` when it defines none.
 */
function definedStatuses(interaction: Interaction): Set<unknown> | null {
  const properties = interaction.event_schema?.properties;
  const status: unknown =
    typeof properties === 'object' && properties !== null && 'status' in properties ? properties.status : undefined;
  const listed: unknown =
    typeof status === 'object' && status !== null && 'enum' in status ? status.enum : undefined;
  if (!Array.isArray(listed)) return null;
  return new Set<unknown>([...listed, ...Object.values(interaction.metric_categories ?? {}).flat()]);
}

export function isStatusDefined(interaction: Interaction, status: string): boolean {
  return definedStatuses(interaction)?.has(status) ?? true;
}

/** Refuses a status the network does not define for the interaction. */
export function assertStatusDefined(interaction: Interaction, status: string): void {
  if (!isStatusDefined(interaction, status)) {
    throw new BulkItemFailure('ACTION_STATUS_UNKNOWN', 'The network does not define this status for this kind of request.');
  }
}

/** The statuses a request does not move on from. */
export function finalStatusesOf(interaction: Interaction): readonly string[] {
  return ['completed', ...(interaction.metric_categories?.reject ?? ['rejected']), ...cancelStatusesOf(interaction)];
}

type Stage = 'waiting' | 'accepted' | 'final';

/**
 * Where a status stands. One that no group names counts as waiting: it is a
 * network's own middle step, or a word stored before statuses were checked, and
 * the request can still be answered.
 */
function stageOf(interaction: Interaction, status: string): Stage {
  const { accept = ['accepted'] } = interaction.metric_categories ?? {};
  // First, because a network may count `completed` as an accept.
  if (status === 'completed') return 'final';
  if (accept.includes(status)) return 'accepted';
  return finalStatusesOf(interaction).includes(status) ? 'final' : 'waiting';
}

/**
 * The order of the receiver's answers (#1304): a waiting request is accepted or
 * rejected, an accepted one is completed, and a rejected, cancelled or
 * completed one is final. Nothing goes back to a status a request starts with.
 * The sender's withdrawal has its own check.
 */
export function mayAnswerWith(interaction: Interaction, from: string, to: string): boolean {
  const stage = stageOf(interaction, from);
  if (stage === 'accepted') return to === 'completed';
  const starts = interaction.metric_categories?.create ?? ['created'];
  return stage === 'waiting' && to !== from && to !== 'completed' && !starts.includes(to);
}

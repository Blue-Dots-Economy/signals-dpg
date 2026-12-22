import type { FastifyBaseLogger } from 'fastify';
import { changeActionStatuses } from '../change_action_status';
import { BulkItemFailure } from '@/utils/bulk_runner';

/**
 * Drives `changeActionStatuses` the way a signed-in party does: it may answer
 * as the target owner, or cancel as the source owner. Returns the HTTP status
 * the routes derive from the outcome and the body, so the cases carried over
 * from the removed `/action/update-status` suite read the same.
 */
export async function changeAsSelf(
  payload: unknown[],
  callerId: string,
  log: FastifyBaseLogger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger,
) {
  const outcome = await changeActionStatuses(payload, {
    resolveParty: async (action, side) => {
      const owner = side === 'source' ? action.source_item_owner : action.target_item_owner;
      if (owner === callerId) return { ok: true, userId: callerId };
      return {
        ok: false,
        failure:
          side === 'source'
            ? new BulkItemFailure('NOT_SOURCE_ITEM_OWNER', 'A request may only be cancelled by the source item owner.')
            : new BulkItemFailure('NOT_TARGET_ITEM_OWNER', 'Only the target item owner may change this status.'),
      };
    },
    channel: 'self',
    actor: `account:${callerId}`,
    log,
  });
  const statusCode = outcome.requestError ? 400 : (outcome.httpStatus ?? 500);
  const body = outcome.requestError
    ? { error: outcome.requestError.code, message: outcome.requestError.message }
    : { results: outcome.results, summary: outcome.summary };
  return { statusCode, json: () => JSON.parse(JSON.stringify(body)) };
}

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ItemReveal } from '@dpg/schemas';
import { requireCapability } from '@/services/authz/opa_decision';
import type { Caller } from '@/services/authz/caller';
import { writeItemRevealAudit, type RevealedItem } from '@/services/items/read_items';
import { sendRefusal, type Refusal } from '../accounts/_account_access';

/** Shared by the item read routes (I2, I3): the reveal gate, the audit and the cache headers. */

export const ITEM_NOT_FOUND: Refusal = {
  status: 404,
  error: 'ITEM_NOT_FOUND',
  message: 'No item with this id is visible to the caller.',
};

const PII_NOT_ALLOWED: Refusal = {
  status: 403,
  error: 'PII_NOT_ALLOWED',
  message: 'Revealing private fields needs the profiles.view_pii permission.',
};

const PII_CHECK_UNAVAILABLE: Refusal = {
  status: 503,
  error: 'PERMISSIONS_UNAVAILABLE',
  message: 'Permissions could not be checked; try again.',
};

/**
 * Whether the caller may reveal: an owner reveals only their own items (custody
 * already holds them to that), an org caller needs `profiles.view_pii`.
 */
export async function revealRefusal(
  request: FastifyRequest,
  caller: Caller,
  reveal: readonly ItemReveal[],
): Promise<Refusal | null> {
  if (reveal.length === 0 || caller.kind === 'owner') return null;
  const outcome = await requireCapability(request, 'profiles.view_pii');
  if (outcome === 'ok') return null;
  return outcome === 'refused' ? PII_NOT_ALLOWED : PII_CHECK_UNAVAILABLE;
}

/**
 * Writes the reveal audit, then sets the cache header. Returns false (and
 * answers 500) when the audit cannot be written: revealed data is never sent
 * unaudited.
 */
export async function auditAndCache(
  request: FastifyRequest,
  reply: FastifyReply,
  revealed: readonly RevealedItem[],
): Promise<boolean> {
  try {
    await writeItemRevealAudit(revealed, request.user.id);
  } catch (err) {
    request.log.error(
      { err, operation: 'items.read.reveal_audit', revealed_count: revealed.length },
      'Failed to write pii_reveal_audit rows; refusing the reveal',
    );
    sendRefusal(request, reply, {
      status: 500,
      error: 'REVEAL_AUDIT_FAILED',
      message: 'The reveal could not be recorded, so nothing was revealed.',
    });
    return false;
  }
  if (revealed.length > 0) {
    request.log.info(
      { operation: 'items.read.reveal', revealed_count: revealed.length, forwarded_sub: request.forwarded_user?.sub },
      'item private data revealed',
    );
  }
  // Private data: never stored by a shared cache, and not at all once revealed.
  reply.header('cache-control', revealed.length > 0 ? 'private, no-store' : 'private, no-cache');
  return true;
}

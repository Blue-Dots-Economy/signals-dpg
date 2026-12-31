import { createHash } from 'node:crypto';
import z from '@dpg/schemas';
import { db } from '@api/db/postgres/drizzle_config';
import { findStoredResponse, type IdempotencyScope } from '@/services/idempotency';
import { stableStringify } from '@/utils/stable_stringify';

const NO_CALL_ID_MS = 10 * 60_000;

/** What is kept for a repeat: the id, never the caller's details. */
const Kept = z.object({ id: z.string() });

/** What to store under a `repeatScope`, so that `findRepeat` finds it. */
export const keep = (id: string): z.infer<typeof Kept> => ({ id });

/**
 * One create, so that a bot or its platform sending it twice makes one. The
 * same call, number and body within 24 hours is a repeat; without a call id,
 * within 10 minutes.
 */
export function repeatScope(input: {
  route: string;
  client_id: string;
  phone: string;
  call_id: string | undefined;
  body: Record<string, unknown>;
}): IdempotencyScope {
  const { call_id: _call, caller_phone: _phone, ...body } = input.body;
  const key = createHash('sha256')
    .update(stableStringify({ phone: input.phone, call_id: input.call_id ?? null, body }))
    .digest('hex');
  return {
    callerId: `voice:${input.client_id}`,
    route: input.route,
    key,
    requestHash: key,
    ...(input.call_id === undefined ? { ttlMs: NO_CALL_ID_MS } : {}),
  };
}

/** The id the first of these requests made, or null when this is the first. */
export async function findRepeat(scope: IdempotencyScope): Promise<string | null> {
  const stored = await findStoredResponse(db, scope);
  return stored.kind === 'replay' ? Kept.parse(stored.body).id : null;
}

const TWIN_TRIES = 10;
const TWIN_WAIT_MS = 50;

/**
 * As `findRepeat`, for a create refused because the same request, sent at the
 * same moment, got there first: that one may still be storing its id.
 */
export async function awaitRepeat(scope: IdempotencyScope): Promise<string | null> {
  for (let attempt = 0; attempt < TWIN_TRIES; attempt++) {
    const id = await findRepeat(scope);
    if (id !== null) return id;
    await new Promise((resolve) => setTimeout(resolve, TWIN_WAIT_MS));
  }
  return null;
}

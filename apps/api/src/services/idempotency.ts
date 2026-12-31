/**
 * Idempotency-Key for create routes (docs/standards/api-standard.md, safe retries).
 *
 * A route reads the key, replays a stored response if one exists, and otherwise
 * stores its success response inside the same transaction as its write. Because
 * the key row and the write commit together, a retry can never see a stored
 * response for a write that rolled back, nor repeat a write that committed.
 * Two concurrent requests with one key both reach the insert; the primary key
 * lets one commit and the other fails with a unique violation, rolls back its
 * own write and replays the winner's response.
 *
 * Only success responses are stored: a failed request writes nothing, so its
 * retry simply runs again.
 */
import { createHash } from 'node:crypto';
import { and, eq, gt, lt } from 'drizzle-orm';
import type { FastifyReply } from 'fastify';
import { idempotency_key } from '@api/db/postgres/schema';
import type { DbOrTx } from '@/services/db_types';
import { stableStringify } from '@/utils/stable_stringify';

const TTL_MS = 24 * 60 * 60 * 1000;
// RFC 9110 token-ish: visible ASCII only, so the key is safe in logs and SQL params.
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;

export type IdempotencyScope = {
  callerId: string;
  route: string;
  key: string;
  requestHash: string;
  /** How long the answer is kept; 24 hours when left out. */
  ttlMs?: number;
};

export type KeyRead = { ok: true; scope: IdempotencyScope | null } | { ok: false };

export type StoredResponse =
  | { kind: 'none' }
  | { kind: 'replay'; status: number; body: unknown }
  | { kind: 'mismatch' };

/** Validates the header and scopes the key to the caller (acting org and coordinator included) and route. */
export function readIdempotencyKey(input: {
  header: unknown;
  userId?: string;
  actingOrgId?: string;
  /** The coordinator the org call is for, so two in one org never share an answer. */
  coordinatorId?: string;
  route: string;
  body: unknown;
}): KeyRead {
  if (input.header === undefined) return { ok: true, scope: null };
  if (typeof input.header !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(input.header)) return { ok: false };
  const caller = input.userId ?? 'anonymous';
  return {
    ok: true,
    scope: {
      callerId: [caller, input.actingOrgId, input.actingOrgId && input.coordinatorId].filter(Boolean).join('|'),
      route: input.route,
      key: input.header,
      requestHash: createHash('sha256').update(stableStringify(input.body)).digest('hex'),
    },
  };
}

export async function findStoredResponse(
  conn: DbOrTx,
  scope: IdempotencyScope,
  now: Date = new Date()
): Promise<StoredResponse> {
  const [row] = await conn
    .select()
    .from(idempotency_key)
    .where(
      and(
        eq(idempotency_key.callerId, scope.callerId),
        eq(idempotency_key.route, scope.route),
        eq(idempotency_key.key, scope.key),
        gt(idempotency_key.expiresAt, now)
      )
    )
    .limit(1);
  if (!row) return { kind: 'none' };
  if (row.requestHash !== scope.requestHash) return { kind: 'mismatch' };
  return { kind: 'replay', status: row.responseStatus, body: row.responseBody };
}

/**
 * Stores the response; call inside the write's transaction. First deletes this
 * caller's expired keys, which also frees an expired row with the same key.
 */
export async function saveResponse(
  tx: DbOrTx,
  scope: IdempotencyScope | null,
  status: number,
  body: unknown,
  now: Date = new Date()
): Promise<void> {
  if (!scope) return;
  await tx
    .delete(idempotency_key)
    .where(and(eq(idempotency_key.callerId, scope.callerId), lt(idempotency_key.expiresAt, now)));
  await tx.insert(idempotency_key).values({
    callerId: scope.callerId,
    route: scope.route,
    key: scope.key,
    requestHash: scope.requestHash,
    responseStatus: status,
    responseBody: body,
    createdAt: now,
    expiresAt: new Date(now.getTime() + (scope.ttlMs ?? TTL_MS)),
  });
}

/** True for the unique violation a concurrent request with the same key raises. */
export function isIdempotencyConflict(err: unknown): boolean {
  const pg = (e: unknown): { code?: unknown; constraint?: unknown } | null =>
    typeof e === 'object' && e !== null ? e : null;
  const direct = pg(err);
  const cause = pg(direct && 'cause' in direct ? direct.cause : null);
  return [direct, cause].some((e) => e?.code === '23505' && e.constraint === 'idempotency_key_pkey');
}

/** Sends a refusal; the default is the older `{ error, message }` body. */
export type IdempotencyRefusal = (status: number, error: string, message: string) => FastifyReply;

const legacyRefusal =
  (reply: FastifyReply): IdempotencyRefusal =>
  (status, error, message) =>
    reply.code(status).send({ error, message });

export function sendInvalidKey(reply: FastifyReply, refuse: IdempotencyRefusal = legacyRefusal(reply)) {
  return refuse(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 1-255 visible ASCII characters');
}

/** Sends a stored outcome; returns undefined when nothing is stored, so the route runs. */
export function sendStored(
  reply: FastifyReply,
  stored: StoredResponse,
  refuse: IdempotencyRefusal = legacyRefusal(reply),
) {
  if (stored.kind === 'none') return undefined;
  if (stored.kind === 'mismatch') {
    return refuse(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
  }
  return reply.header('idempotent-replayed', 'true').code(stored.status).send(stored.body);
}


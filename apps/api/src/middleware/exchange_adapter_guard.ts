import type { FastifyReply, FastifyRequest } from 'fastify';
import { peer_instance_guard_strict } from '@/middleware/peer_instance_guard';
import { isExchangeAdapterCaller } from '@/utils/exchange_adapter_caller';

/**
 * `/network/action/perform`: a signals-dpg peer (strict HMAC) or the Exchange
 * Adapter with its Keycloak token (R21-6). If Keycloak cannot be reached the
 * HMAC check decides, which an Adapter call fails.
 */
export async function peer_or_exchange_adapter_guard(
  request: FastifyRequest,
  reply: FastifyReply
) {
  if (await isExchangeAdapterCaller(request).catch(() => false)) return;
  return peer_instance_guard_strict(request, reply);
}

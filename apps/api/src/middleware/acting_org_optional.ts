import type { FastifyRequest, FastifyReply } from 'fastify';
import { acting_org_preHandler } from './acting_org.js';
import { callerChannel } from '@/services/authz/caller_channel';

const get_header_value = (raw: string | string[] | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  const first = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = first?.trim();
  return trimmed ? trimmed : undefined;
};

/**
 * Optional variant of `acting_org_preHandler`, for routes that accept both
 * self-acted and acting-org calls (e.g. `/api/v1/action/*`). With no header
 * (or a blank one), `request.acting_org` stays undefined and the route decides;
 * otherwise the strict preHandler runs. A forwarded coordinator token always
 * runs it: its org comes from the token, so no header is needed (#1054). A
 * narrowed service client always runs it too: it acts only for an org.
 */
export const acting_org_preHandler_optional = async (
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | undefined> => {
  const acting_org_id = get_header_value(
    request.headers['x-acting-org-id'] as string | string[] | undefined,
  );
  if (
    !acting_org_id &&
    request.forwarded_user === undefined &&
    callerChannel(request) !== 'narrowed'
  ) {
    return undefined;
  }
  return acting_org_preHandler(request, reply);
};

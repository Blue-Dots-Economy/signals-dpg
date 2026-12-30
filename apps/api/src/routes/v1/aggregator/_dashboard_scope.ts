import { and, eq, type SQL } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { item_metrics } from '@api/db/postgres/schema/metrics';
import { apiConfig } from '@/config';
import { COORDINATOR_REQUIRED, coordinatorScope } from '@/services/authz/profile_reach';

export interface DashboardScope {
  org_id: string;
  /** The metrics rows the caller may count: a coordinator's own, or the owner's whole org. */
  rows: SQL | undefined;
  domains: string[];
}

export interface DashboardRefusal {
  status: number;
  error: string;
  message: string;
}

/** What a dashboard or export call covers: whose rows, and which served domains. */
export function dashboardScope(
  request: FastifyRequest,
  requestedDomain: string | undefined,
): DashboardScope | DashboardRefusal {
  const acting = request.acting_org;
  if (acting?.org_type !== 'aggregator') {
    return { status: 403, error: 'NOT_AGGREGATOR', message: 'caller must act on behalf of an aggregator org' };
  }
  const scope = coordinatorScope(request);
  if (scope.kind === 'missing') return COORDINATOR_REQUIRED;

  const served = [...new Set(apiConfig.served_domains.map((d) => d.domain))];
  if (requestedDomain && !served.includes(requestedDomain)) {
    return {
      status: 400,
      error: 'DOMAIN_NOT_CONFIGURED',
      message: `?domain=${requestedDomain} is not served by this instance`,
    };
  }
  return {
    org_id: acting.org_id,
    rows: and(
      eq(item_metrics.onboardedByOrgId, acting.org_id),
      scope.kind === 'coordinator' ? eq(item_metrics.onboardedByCoordinatorId, scope.coordinator_id) : undefined,
    ),
    domains: requestedDomain ? [requestedDomain] : served,
  };
}

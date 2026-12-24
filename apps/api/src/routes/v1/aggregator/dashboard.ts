import type {
  FastifyPluginAsync,
  FastifyRequest,
  FastifyReply,
} from 'fastify';
import { db } from '@api/db/postgres/drizzle_config';
import { item_metrics } from '../../../../db/postgres/schema/metrics.js';
import { readConfiguredDomains } from '@/utils/org_metadata';
import { eq, and, sql, desc, getTableColumns, inArray, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  resolve_private_display_names,
  type NameResolutionLog,
} from '@/utils/private_display_name';
import {
  DashboardRequestQuery,
  DashboardResponse,
  type DashboardRequestQuery as DQ,
} from '@dpg/schemas';
import {
  check_and_refresh_if_stale,
  TTL_SECONDS,
} from '@/services/metrics/staleness';
import { item_verification } from '@api/db/postgres/schema';
import { getVerificationSettings } from '@/feature_configs';
import { apiConfig } from '@/config';
import { compareCodeUnits } from '@dpg/schemas';
import { verifiedFields } from '@/services/verification/field_state';
import type { VerificationRow } from '@/services/verification/records';
import { loadCurrentRows } from '@/services/verification/records';

/**
 * GET /api/v1/aggregator/dashboard
 *
 * Returns a per-domain rollup + paginated items list for the acting
 * aggregator. The set of in-scope domains is determined by
 * `organization.metadata.domains` (a JSON string column); callers
 * can narrow to one with `?domain=`.
 *
 * Auth/acting_org resolution happens upstream in aggregator_routes'
 * preHandler chain. This handler enforces:
 *   - acting org_type === 'aggregator'           → 403 NOT_AGGREGATOR
 *   - org.metadata.domains is non-empty array    → 400 NO_DOMAINS_CONFIGURED
 *   - ?domain= (when present) is in that set     → 400 DOMAIN_NOT_CONFIGURED
 *
 * Per-domain staleness is refreshed in parallel via Promise.all. The
 * top-level metadata.last_computed_at is the earliest across all scoped
 * domains; metadata.refreshed is true if any domain was refreshed.
 */
type DashboardRequest = FastifyRequest<{ Querystring: DQ }>;

const JOINED_ON_TIMEZONE = 'Asia/Kolkata';

/** Every lifecycle_status value an item can hold. */
const ALL_LIFECYCLES = ['draft', 'live', 'paused', 'retired'] as const;
/** Applied when the caller supplies no valid lifecycle value. */
const DEFAULT_LIFECYCLES = ['live', 'draft'] as const;

/**
 * Resolve the `?lifecycle=` query into a concrete set of lifecycle_status
 * values to filter on. Splits the comma list, trims, drops unknown values,
 * and falls back to the default (live + draft) when nothing valid remains
 * (absent param, empty string, or all-invalid input).
 */
export function resolve_lifecycle_filter(lifecycle: string | undefined): string[] {
  const requested = lifecycle?.split(',').map((s) => s.trim()).filter(Boolean) ?? [];
  const valid = requested.filter((s) => (ALL_LIFECYCLES as readonly string[]).includes(s));
  return valid.length ? valid : [...DEFAULT_LIFECYCLES];
}

export const aggregator_dashboard: FastifyPluginAsync = async (app) => {
  app.route({
    method: 'GET',
    url: '/dashboard',
    config: { rbac: { capability: 'profiles.view' } },
    schema: {
      tags: ['aggregator'],
      querystring: DashboardRequestQuery,
      response: { 200: DashboardResponse },
    },
    handler: aggregator_dashboard_handler,
  });
};

export const aggregator_dashboard_handler = async (
  request: DashboardRequest,
  reply: FastifyReply,
) => {
  const acting = request.acting_org;
  if (!acting || acting.org_type !== 'aggregator') {
    return reply.code(403).send({
      error: 'NOT_AGGREGATOR',
      message: 'caller must act on behalf of an aggregator org',
    });
  }

  const configured_domains = await readConfiguredDomains(acting.org_id);
  if (configured_domains.length === 0) {
    return reply.code(400).send({
      error: 'NO_DOMAINS_CONFIGURED',
      message: 'org.metadata.domains is empty — re-upsert with domains array',
    });
  }

  const { page, limit, domain: requested_domain, status, refresh, lifecycle, verification, joined_on_from, joined_on_to, onboarded_via } =
    request.query;
  let scope: string[] = configured_domains;
  if (requested_domain) {
    if (!configured_domains.includes(requested_domain)) {
      return reply.code(400).send({
        error: 'DOMAIN_NOT_CONFIGURED',
        message: `?domain=${requested_domain} is not in org.metadata.domains`,
      });
    }
    scope = [requested_domain];
  }

  // Parallel staleness check per (org, domain) — each has its own
  // advisory-lock key (see services/metrics/staleness.ts), so domains
  // can refresh concurrently without blocking each other.
  const staleness = await Promise.all(
    scope.map((d) => check_and_refresh_if_stale(acting.org_id, d, refresh)),
  );
  const earliest_last_computed = staleness
    .map((s) => s.last_computed_at)
    .filter((d): d is Date => d !== null)
    .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  const any_refreshed = staleness.some((s) => s.refreshed);

  const by_domain: Record<string, unknown> = {};
  const blockOptions: DomainBlockOptions = {
    page,
    limit,
    status,
    lifecycle,
    verificationTab: verification,
    joinedOnFrom: joined_on_from,
    joinedOnTo: joined_on_to,
    onboardedVia: onboarded_via?.split(','),
    log: request.log,
  };
  for (const d of scope) {
    by_domain[d] = await build_domain_block(acting.org_id, d, blockOptions); // NOSONAR typescript:S9382 domains run one at a time to bound DB load
  }

  return {
    by_domain,
    metadata: {
      last_computed_at: earliest_last_computed?.toISOString() ?? null,
      ttl_seconds: TTL_SECONDS,
      refreshed: any_refreshed,
    },
  };
};

interface DomainBlockOptions {
  page: number;
  limit: number;
  status: string | undefined;
  lifecycle: string | undefined;
  verificationTab: 'all' | 'needs_review' | 'verified';
  joinedOnFrom: string | undefined;
  joinedOnTo: string | undefined;
  onboardedVia: string[] | undefined;
  log?: NameResolutionLog;
}

function verificationTabWhere(verificationOn: boolean, tab: DomainBlockOptions['verificationTab'], verified: SQL, needsReview: SQL): SQL | undefined {
  if (!verificationOn || tab === 'all') return undefined;
  return tab === 'verified' ? verified : needsReview;
}

async function build_domain_block(org_id: string, domain: string, options: DomainBlockOptions) {
  const { page, limit, status, lifecycle, verificationTab, log } = options;
  const network = apiConfig.served_domains.find((b) => b.domain === domain)?.network;
  const settings = network ? await getVerificationSettings(network, domain) : null;
  const verificationOn = settings !== null;
  const currentRow = (extra: SQL) =>
    sql`EXISTS (SELECT 1 FROM ${item_verification} iv WHERE iv.item_id = ${item_metrics.itemId}::uuid AND iv.record_status IN ('pending', 'active') AND ${extra})`;
  const hasCurrent = currentRow(sql`true`);
  const flaggedForReview = currentRow(sql`iv.needs_review`);
  const verified = currentRow(sql`iv.record_status = 'active' AND NOT iv.needs_review`);
  const needsReview = sql`((${item_metrics.lifecycleStatus} = 'live' AND NOT ${hasCurrent}) OR ${flaggedForReview})`;
  const tabWhere = verificationTabWhere(verificationOn, verificationTab, verified, needsReview);
  // Resolve the requested lifecycle set (comma-list → known values, default
  // live+draft). `lifecycleList` is the SQL fragment for the raw rollup/mode
  // queries; `lifecycleFilter` drives the query-builder `inArray` below.
  const lifecycleFilter = resolve_lifecycle_filter(lifecycle);
  const lifecycleList = sql.join(lifecycleFilter.map((s) => sql`${s}`), sql`, `);

  const base_where = and(
    eq(item_metrics.onboardedByOrgId, org_id),
    eq(item_metrics.itemDomain, domain),
    inArray(item_metrics.lifecycleStatus, lifecycleFilter),
  );
  const filter_where = and(
    base_where,
    status ? eq(item_metrics.profileStatus, status) : undefined,
    tabWhere,
    ...joinedOnWhere(options),
  );

  // Per-(direction,bucket) integer extraction from the jsonb action maps.
  const jint = (col: AnyPgColumn, bucket: string) =>
    sql`COALESCE((${col}->>${bucket})::int, 0)`;
  const dirSum = (col: AnyPgColumn) =>
    sql`(${jint(col, 'create')} + ${jint(col, 'accept')} + ${jint(col, 'reject')} + ${jint(col, 'cancel')})`;
  // Total actions on a row = initiated + received across all buckets.
  const rowTotal = sql`(${dirSum(item_metrics.initiated)} + ${dirSum(item_metrics.received)})`;

  // Single aggregate query for the rollup tiles + derived metrics.
  // ?status= filters the items list but NOT the rollup counts — those
  // reflect the full domain population regardless of the status filter.
  const rollupRes: unknown = await db.execute(sql`
    SELECT
      COUNT(*)::int AS total_items,
      COUNT(*) FILTER (WHERE ${item_metrics.profileCompletionPct} >= 100)::int AS complete_profiles,
      COUNT(*) FILTER (WHERE ${rowTotal} > 0)::int AS has_applications,

      COUNT(*) FILTER (WHERE ${item_metrics.profileStatus} = 'new')::int      AS s_new,
      COUNT(*) FILTER (WHERE ${item_metrics.profileStatus} = 'active')::int   AS s_active,
      COUNT(*) FILTER (WHERE ${item_metrics.profileStatus} = 'at_risk')::int  AS s_at_risk,
      COUNT(*) FILTER (WHERE ${item_metrics.profileStatus} = 'inactive')::int AS s_inactive,

      COALESCE(SUM(${jint(item_metrics.initiated, 'create')}), 0)::int AS bi_create,
      COALESCE(SUM(${jint(item_metrics.initiated, 'accept')}), 0)::int AS bi_accept,
      COALESCE(SUM(${jint(item_metrics.initiated, 'reject')}), 0)::int AS bi_reject,
      COALESCE(SUM(${jint(item_metrics.initiated, 'cancel')}), 0)::int AS bi_cancel,

      COALESCE(SUM(${jint(item_metrics.received, 'create')}), 0)::int AS br_create,
      COALESCE(SUM(${jint(item_metrics.received, 'accept')}), 0)::int AS br_accept,
      COALESCE(SUM(${jint(item_metrics.received, 'reject')}), 0)::int AS br_reject,
      COALESCE(SUM(${jint(item_metrics.received, 'cancel')}), 0)::int AS br_cancel,

      COUNT(DISTINCT ${item_metrics.ownerUserId})::int AS total_users,
      COALESCE(SUM(${rowTotal}), 0)::int AS total_actions,
      COUNT(DISTINCT ${item_metrics.ownerUserId}) FILTER (
        WHERE ${rowTotal} > 0
      )::int AS engaged_users,
      COUNT(*) FILTER (WHERE ${needsReview})::int AS v_needs_review,
      COUNT(*) FILTER (WHERE ${verified})::int AS v_verified
    FROM ${item_metrics}
    WHERE ${item_metrics.onboardedByOrgId} = ${org_id}
      AND ${item_metrics.itemDomain} = ${domain}
      AND ${item_metrics.lifecycleStatus} IN (${lifecycleList});
  `);
  const rollupRow: Record<string, number> = (Array.isArray(rollupRes)
    ? (rollupRes as Array<Record<string, number>>)[0]
    : ((rollupRes as { rows?: Array<Record<string, number>> }).rows ?? [])[0]) ?? {};

  const modeRes: unknown = await db.execute(sql`
    SELECT ${item_metrics.onboardedVia} AS via, COUNT(*)::int AS n
    FROM ${item_metrics}
    WHERE ${item_metrics.onboardedByOrgId} = ${org_id}
      AND ${item_metrics.itemDomain} = ${domain}
      AND ${item_metrics.lifecycleStatus} IN (${lifecycleList})
    GROUP BY ${item_metrics.onboardedVia};
  `);
  const modeRows: Array<{ via: string | null; n: number }> = Array.isArray(modeRes)
    ? (modeRes as Array<{ via: string | null; n: number }>)
    : ((modeRes as { rows?: Array<{ via: string | null; n: number }> }).rows ?? []);
  const mode_wise_counts: Record<string, number> = {};
  for (const r of modeRows) if (r?.via) mode_wise_counts[r.via] = r.n;

  const total_items = rollupRow.total_items ?? 0;
  const total_users = rollupRow.total_users ?? 0;
  const total_actions = rollupRow.total_actions ?? 0;
  const engaged_users = rollupRow.engaged_users ?? 0;

  const rollup = {
    total_items,
    complete_profiles: rollupRow.complete_profiles ?? 0,
    has_applications: rollupRow.has_applications ?? 0,
    by_status: {
      new: rollupRow.s_new ?? 0,
      active: rollupRow.s_active ?? 0,
      at_risk: rollupRow.s_at_risk ?? 0,
      inactive: rollupRow.s_inactive ?? 0,
    },
    by_initiated_action_status: {
      create: rollupRow.bi_create ?? 0,
      accept: rollupRow.bi_accept ?? 0,
      reject: rollupRow.bi_reject ?? 0,
      cancel: rollupRow.bi_cancel ?? 0,
    },
    by_received_action_status: {
      create: rollupRow.br_create ?? 0,
      accept: rollupRow.br_accept ?? 0,
      reject: rollupRow.br_reject ?? 0,
      cancel: rollupRow.br_cancel ?? 0,
    },
    total_users,
    avg_items_per_user: total_users > 0 ? total_items / total_users : 0,
    avg_actions_per_user: engaged_users > 0 ? total_actions / engaged_users : 0,
    mode_wise_counts,
    ...(verificationOn
      ? { verification: { needs_review: rollupRow.v_needs_review ?? 0, verified: rollupRow.v_verified ?? 0 } }
      : {}),
  };

  const total_rows = (await db
    .select({ n: sql<number>`count(*)::int` })
    .from(item_metrics)
    .where(filter_where!)) as Array<{ n: number }>;
  const total_matching = total_rows[0]?.n ?? 0;

  const list_rows = await db
    .select(getTableColumns(item_metrics))
    .from(item_metrics)
    .where(filter_where!)
    .orderBy(desc(item_metrics.profileLastUpdatedAt), desc(item_metrics.itemId))
    .limit(limit)
    .offset((page - 1) * limit);

  // Every row here is a participant this aggregator onboarded
  // (filter_where pins onboarded_by_org_id), so revealing the private
  // display name needs no further authorization — same entitlement rule
  // as GET /admin/participant.
  const private_names = await resolve_private_display_names(list_rows, log);
  const requiredNow = new Set(settings?.fields.required ?? []);
  const verificationRows = verificationOn ? await loadCurrentRows(list_rows.map((r) => r.itemId)) : new Map<string, VerificationRow>();

  const items_out = list_rows.map((r) => ({
    profile_item_id: r.itemId,
    user_id: r.ownerUserId ?? null,

    item_network: r.itemNetwork,
    item_domain: r.itemDomain,
    item_type: r.itemType,
    name: private_names.get(r.itemId) ?? r.displayName,
    onboarded_via: r.onboardedVia,

    profile_status: r.profileStatus as 'new' | 'active' | 'at_risk' | 'inactive' | null,
    lifecycle_status: r.lifecycleStatus as 'draft' | 'live' | 'paused' | 'retired',
    profile_completion_pct: r.profileCompletionPct,
    profile_created_at: r.profileCreatedAt?.toISOString() ?? null,
    profile_last_updated_at: r.profileLastUpdatedAt?.toISOString() ?? null,
    age_days: r.ageDays,

    // Stored as jsonb maps by recompute; passed through unchanged. Counts are
    // full maps; last_*_at maps are sparse (only buckets that occurred).
    initiated: r.initiated ?? {},
    received: r.received ?? {},
    last_initiated_at: r.lastInitiatedAt ?? {},
    last_received_at: r.lastReceivedAt ?? {},

    actionable_tags: r.actionableTags ?? [],

    ...(verificationOn ? { verification: rowVerification(r.lifecycleStatus, verificationRows.get(r.itemId), requiredNow) } : {}),
  }));

  return {
    rollup,
    items: items_out,
    total_matching,
    next_cursor: list_rows.length === limit ? String(page + 1) : null,
  };
}

export default aggregator_dashboard;

/** The per-row verification block: read from the profile's current row, never from the timed metrics or its values. */
function rowVerification(lifecycle: string | null, row: VerificationRow | undefined, requiredNow: ReadonlySet<string>) {
  const entries = Object.entries(row?.attributes ?? {});
  const active = row?.recordStatus === 'active';
  const needsReview = row?.needsReview ?? false;
  return {
    status: active ? ('verified' as const) : ('pending' as const),
    can_verify: lifecycle === 'live' && (!row || needsReview || row.recordStatus === 'pending'),
    changed_fields: entries.filter(([, e]) => e.required && !e.valid).map(([field]) => field).sort(compareCodeUnits),
    fields_to_check_again: active ? (row?.fieldsToCheckAgain ?? []) : [],
    verified_at: active ? (row?.issuedAt?.toISOString() ?? null) : null,
    verified_by: active ? (row?.verifiedBy ?? null) : null,
    verified_fields: row ? verifiedFields(row.attributes) : [],
    required_verified: entries.filter(([field, e]) => e.valid && requiredNow.has(field)).length,
    has_check_again: entries.some(([, e]) => !e.valid),
    needs_review: needsReview,
  };
}

/** Profiles created inside the requested dates (inclusive, India time) and through the requested channels. */
function joinedOnWhere(options: DomainBlockOptions): SQL[] {
  const out: SQL[] = [];
  if (options.joinedOnFrom) {
    out.push(sql`${item_metrics.profileCreatedAt} >= (${options.joinedOnFrom}::date::timestamp AT TIME ZONE ${JOINED_ON_TIMEZONE})`);
  }
  if (options.joinedOnTo) {
    out.push(sql`${item_metrics.profileCreatedAt} < ((${options.joinedOnTo}::date + 1)::timestamp AT TIME ZONE ${JOINED_ON_TIMEZONE})`);
  }
  if (options.onboardedVia) out.push(inArray(item_metrics.onboardedVia, options.onboardedVia));
  return out;
}

import z from 'zod';

const StatusEnum = z.enum(['new', 'active', 'at_risk', 'inactive']);
const BucketEnum = z.enum(['create', 'accept', 'reject', 'cancel']);
const LifecycleEnum = z.enum(['draft', 'live', 'paused', 'retired']);

/**
 * Query parameters for GET /api/v1/aggregator/dashboard.
 *
 * page, limit  — offset pagination over item_metrics.
 * domain       — narrows the response to one of org.metadata.domains.
 * status       — comma-separated profile_status values; rows matching any of them.
 * lifecycle    — comma-separated lifecycle_status values; default 'live,draft'.
 * q            — accepted but currently ignored.
 * refresh      — force recompute, bypass TTL, blocking advisory lock.
 */
export const DashboardRequestQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  domain: z.string().min(1).optional(),
  status: z
    .string()
    .transform((v) => v.split(',').map((t) => t.trim()))
    .pipe(z.array(StatusEnum).refine((list) => new Set(list).size === list.length, 'a status is listed twice'))
    .optional()
    .describe("Comma-separated profile_status values (new, active, at_risk, inactive), e.g. 'new,active'. Rows matching any of them."),
  lifecycle: z.string().min(1).optional()
    .describe("Comma-separated lifecycle_status values, e.g. 'live,draft'. Default: live,draft."),
  q: z.string().min(1).max(200).optional(),
  refresh: z.enum(['true', 'false']).transform((v) => v === 'true').optional().default(false),
  verification: z.enum(['all', 'needs_review', 'verified']).optional().default('all'),
  joined_on_from: z.iso.date().optional().describe('Profiles created on or after this date (YYYY-MM-DD, India time).'),
  joined_on_to: z.iso.date().optional().describe('Profiles created on or before this date (YYYY-MM-DD, India time).'),
});

export const ItemRollup = z.object({
  // profile-level tiles
  total_items: z.number(),
  complete_profiles: z.number(),
  has_applications: z.number(),
  by_status: z.record(StatusEnum, z.number()),

  // directional action rollups
  by_initiated_action_status: z.record(BucketEnum, z.number()),
  by_received_action_status: z.record(BucketEnum, z.number()),

  // user-level (computed over the full dataset, not the paginated page)
  total_users: z.number(),
  avg_items_per_user: z.number(),
  avg_actions_per_user: z.number(),
  mode_wise_counts: z.record(z.string(), z.number()),
  verification: z.object({ needs_review: z.number(), verified: z.number() }).optional(),
});

/**
 * One item row — one row per profile. `profile_item_id` is the required
 * per-row key (a user with N profiles is N rows). `user_id` is an optional
 * passthrough for traceability; no aggregator compute depends on it.
 *
 * `initiated` / `received` are full count maps (every bucket present).
 * `last_initiated_at` / `last_received_at` are sparse: buckets that never
 * occurred are omitted, not null.
 */
export const ItemRow = z.object({
  profile_item_id: z.string(),
  user_id: z.string().nullable(),

  item_network: z.string(),
  item_domain: z.string(),
  item_type: z.string(),
  name: z.string(),
  onboarded_via: z.string().nullable(),

  profile_status: StatusEnum.nullable(),
  lifecycle_status: LifecycleEnum.optional(),
  profile_completion_pct: z.number().nullable(),
  profile_created_at: z.string().nullable(),
  profile_last_updated_at: z.string().nullable(),
  age_days: z.number().nullable(),

  initiated: z.record(BucketEnum, z.number()),
  received: z.record(BucketEnum, z.number()),
  last_initiated_at: z.partialRecord(BucketEnum, z.string()),
  last_received_at: z.partialRecord(BucketEnum, z.string()),

  actionable_tags: z.array(z.string()),

  verification: z
    .object({
      status: z.enum(['pending', 'verified', 'not_applicable']),
      can_verify: z.boolean(),
      can_revoke: z.boolean().describe('Ticks on this profile can be removed now, including on a draft.'),
      changed_fields: z.array(z.string()).meta({ deprecated: true }),
      fields_to_check_again: z.array(z.string()).meta({ deprecated: true }),
      verified_at: z.string().nullable(),
      verified_by: z.string().nullable(),
      verified_fields: z.array(z.string()).describe('Names of the ticked details.'),
      required_verified: z.number().int().describe('Required details ticked.'),
      has_check_again: z.boolean().describe('A ticked detail was edited and waits for a check.'),
      needs_review: z.boolean().describe('The coordinator has a detail to check.'),
    })
    .optional(),
});

export const DomainBlock = z.object({
  rollup: ItemRollup,
  items: z.array(ItemRow),
  total_matching: z.number(),
  next_cursor: z.string().nullable(),
});

export const DashboardResponse = z.object({
  by_domain: z.record(z.string(), DomainBlock),
  metadata: z.object({
    last_computed_at: z.string().nullable(),
    ttl_seconds: z.number(),
    refreshed: z.boolean(),
  }),
});

export const ExportQuery = z.object({
  domain: z.string().min(1).optional(),
  status: StatusEnum.optional(),
  q: z.string().min(1).max(200).optional(),
  refresh: z.enum(['true', 'false']).transform((v) => v === 'true').optional().default(false),
});

export type DashboardRequestQuery = z.infer<typeof DashboardRequestQuery>;
export type ItemRollup = z.infer<typeof ItemRollup>;
export type ItemRow = z.infer<typeof ItemRow>;
export type DomainBlock = z.infer<typeof DomainBlock>;
export type DashboardResponse = z.infer<typeof DashboardResponse>;
export type ExportQuery = z.infer<typeof ExportQuery>;

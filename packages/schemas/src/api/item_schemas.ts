import { items } from '@dpg/database';
import { createInsertSchema, createSelectSchema } from 'drizzle-zod';
import z from 'zod';
import { PHONE_E164_SHAPE } from '../phone_rules.js';

const ItemLocationPoint = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  label: z.string().optional(),
});
export const ItemLocationsArray = z.array(ItemLocationPoint);

// Account ids stay plain strings in the API contract, as before the column became uuid.
const itemAccountColumns = { created_by: z.string() };

export const ItemSelectSchema = createSelectSchema(items, itemAccountColumns);
export const ItemResponseSchema = ItemSelectSchema.omit({
  item_private_state: true,
  source_id: true,
  custodian_org_id: true,
  custodian_coordinator_id: true,
  subject_birth_year: true,
  updated_by: true,
  version: true,
  verified_fields: true,
}).extend({
  // Optional so a response path that does not project this column cannot
  // cause a serialization 500.
  lifecycle_status: z.enum(['draft', 'live', 'paused', 'retired']).optional(),
  verification_status: z.enum(['pending', 'verified']).optional(),
  item_locations: ItemLocationsArray,
});

/** Names of the details the coordinator verified, never their values. */
export const VerifiedFieldsSchema = z
  .array(z.string())
  .optional()
  .describe('Names of the details the coordinator verified (never their values). Missing from an older instance: read it as empty.');

/** An item as the network reads (discover, fetch) answer it: the item plus its verified details. */
export const NetworkItemResponseSchema = ItemResponseSchema.extend({ verified_fields: VerifiedFieldsSchema });
export const ItemInsertSchema = createInsertSchema(items, itemAccountColumns);
// Item shape in a match-score request. Coordinates are flat scalars that the UI
// derives from item_locations[0] (apps/ui/src/lib/match-score-api.ts).
export const ItemSnapshotSchema = ItemResponseSchema.omit({
  created_by: true,
  created_at: true,
  updated_at: true,
  item_locations: true,
}).extend({
  item_latitude: z.number().min(-90).max(90).nullable().optional(),
  item_longitude: z.number().min(-180).max(180).nullable().optional(),
});

export const CreateItemBodySchema = ItemInsertSchema.omit({
  created_by: true,
  item_id: true,
  item_instance_url: true,
  item_schema_url: true,
  item_private_state: true,
  created_at: true,
  updated_at: true,
  lifecycle_status: true,
  verification_status: true,
  verified_fields: true,
  source_id: true,
  custodian_org_id: true,
  custodian_coordinator_id: true,
  subject_birth_year: true,
  updated_by: true,
  version: true,
}).extend({
  // Not read on create: POST /items decides the owner itself.
  created_by: z.string().min(1).optional(),
  item_locations: ItemLocationsArray.optional(),
  // A minor's profile held by their guardian's account (#1095): the subject's
  // birth year, and optionally the minor's own phone or email.
  subject_birth_year: z.number().int().min(1900).max(2100).optional(),
  subject_contact: z
    .object({
      phone: z.string().regex(PHONE_E164_SHAPE).optional(),
      email: z.email().optional(),
    })
    .refine((value) => value.phone !== undefined || value.email !== undefined, {
      message: 'subject_contact needs a phone or an email',
    })
    .optional(),
  consent: z
    .object({
      category: z.literal('profile_creation'),
      version: z.number().int().min(1),
      brand: z.string().min(1).nullish(),
    })
    .optional(),
});

/** The channel a consent was captured on, recorded in the consent ledger's metadata. */
export const ConsentChannel = z.enum(['bulk', 'link', 'voice', 'self']);
export type ConsentChannel = z.infer<typeof ConsentChannel>;

/**
 * `POST /items` (signals-dpg#1060, I1). `created_by` is not taken (G8): the
 * owner is the signed-in account, and an org caller names the account with
 * `account_id`. `source_id` (the partner's batch id) and `channel` (where the
 * consent was captured; a QR form is always `link`) are taken from org callers
 * only. Unknown fields are refused rather than ignored.
 */
export const CreateItemsBody = CreateItemBodySchema.omit({ created_by: true })
  .extend({
    account_id: z.string().min(1).optional(),
    source_id: z.string().min(1).max(200).optional(),
    channel: ConsentChannel.optional(),
  })
  .strict();
export type CreateItemsBody = z.infer<typeof CreateItemsBody>;

/**
 * The created item as `POST /items` answers it: private fields masked,
 * timestamps as ISO strings, and `version` (the ETag), so an Idempotency-Key
 * replay of the stored body can rebuild the header.
 */
export const CreatedItemResponse = ItemResponseSchema.extend({
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  version: z.number().int(),
});
export type CreatedItemResponse = z.infer<typeof CreatedItemResponse>;

/** The answer to a create or an edit: the item, and what the owner should check. */
export const WrittenItemResponse = CreatedItemResponse.extend({
  contacts_to_check: z
    .array(z.string())
    .optional()
    .describe(
      'The `named_contacts` roles given no access, because their phone and email do not match one person. Ask the owner to check both. Absent when there are none.',
    ),
});
export type WrittenItemResponse = z.infer<typeof WrittenItemResponse>;

const FetchItemsSchemaBase = z.object({
  item_id: z.uuid().optional(),
  item_network: z.string().min(1),
  item_domain: z.string().min(1),
  item_type: z.string().min(1).optional(),

  item_instance_url: z.url().nullable().optional(),

  item_schema_url: z.url().nullable().optional(),

  // Facet filter; each value is a scalar or a `string[]`. buildWhereClause
  // applies every entry as `item_state ->> field = ANY(...)`, restricted to
  // declared, non-private fields (`resolveAllowedFacetFields`).
  item_state: z.record(z.string(), z.unknown()).optional(),
  item_latitude: z.coerce.number().optional(),
  item_longitude: z.coerce.number().optional(),
  radius_meters: z.coerce.number().positive().optional(),

  // Bounding-box viewport. All four or none; mutually exclusive with a radius
  // centre (see withGeoSearchRefinement).
  min_lat: z.coerce.number().min(-90).max(90).optional(),
  min_lng: z.coerce.number().min(-180).max(180).optional(),
  max_lat: z.coerce.number().min(-90).max(90).optional(),
  max_lng: z.coerce.number().min(-180).max(180).optional(),

  limit: z.coerce.number().int().min(1).max(1000).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  cache_ttl_seconds: z.coerce.number().int().positive().optional(),

  // Retired profiles are excluded unless requested. The first-login redirect
  // check opts in so a retired-only user counts as already set up.
  include_retired: z.enum(['true', 'false']).transform((v) => v === 'true').optional().default(false),

  // Only Verified profiles when true; a query string sends "true", a peer body a boolean.
  verified: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
});

type FetchItemsSchemaShape = z.infer<typeof FetchItemsSchemaBase>;

function withGeoSearchRefinement<T extends z.ZodType>(schema: T) {
  return schema.refine(
    (rawData) => {
      const data = rawData as Partial<FetchItemsSchemaShape>;
      const hasLat = data.item_latitude !== undefined;
      const hasLng = data.item_longitude !== undefined;
      const hasRadius = data.radius_meters !== undefined;
      const hasRadiusCenter = hasLat && hasLng;

      // lat/lng must be supplied as a pair.
      if (hasLat !== hasLng) return false;
      // radius filtering requires a center (lat+lng); radius alone is invalid.
      if (hasRadius && !hasRadiusCenter) return false;

      const bboxValues = [
        data.min_lat,
        data.min_lng,
        data.max_lat,
        data.max_lng,
      ];
      const bboxProvidedCount = bboxValues.filter(
        (value) => value !== undefined
      ).length;
      const hasBbox = bboxProvidedCount === 4;
      const hasPartialBbox = bboxProvidedCount > 0 && bboxProvidedCount < 4;

      // bbox is all-four-or-none.
      if (hasPartialBbox) return false;
      // a radius center and a bbox are mutually exclusive viewport searches.
      if (hasRadiusCenter && hasBbox) return false;

      // lat+lng alone is valid (order-only); lat+lng+radius is valid (filter+order);
      // a full bbox alone is valid (filter).
      return true;
    },
    {
      message:
        'item_latitude and item_longitude must be provided together; radius_meters requires both; min_lat/min_lng/max_lat/max_lng must all be provided together and cannot be combined with a radius center',
      path: ['radius_meters'],
    }
  );
}

export const FetchItemsQuerySchema = withGeoSearchRefinement(FetchItemsSchemaBase);

export const FetchItemsCountBodySchema = withGeoSearchRefinement(
  FetchItemsSchemaBase.omit({
    limit: true,
    offset: true,
    cache_ttl_seconds: true,
  })
);

export const FetchItemsBodySchema = withGeoSearchRefinement(FetchItemsSchemaBase.extend({
  limit: z.number().int().min(1).max(1000),
  offset: z.number().int().min(0),
  cache_ttl_seconds: z.number().int().positive().optional(),
  /**
   * The order the caller wants, forwarded peer-to-peer. `buildDistanceOrderBy`
   * keys off it, so a peer serving `newest` with a radius does not return
   * distance-ordered rows (each peer returns only its top N, so newest items
   * would go missing, not just misordered). It must be declared here because
   * Zod strips undeclared keys before the handler reads them.
   * Absent means infer from the presence of coordinates.
   */
  order_by: z.enum(['distance', 'created_at']).optional(),
}));

const MarkersSchemaBase = FetchItemsSchemaBase.extend({
  // No max here: the route caps it at the instance's MARKERS_MAX_LIMIT instead of rejecting it.
  limit: z.coerce.number().int().min(1).default(200),

  // Free-text match against non-private item_state values
  // (`resolveAllowedFacetFields`), AND-ed with the request's viewport. Only the
  // raw `q` is forwarded to peers; each resolves its own allowed fields.
  q: z.string().trim().min(1).optional(),
});

export const MarkersQuerySchema = withGeoSearchRefinement(
  MarkersSchemaBase.extend({
    // Blue Dots exchange: `all` (default) own markers and other
    // exchanges' copies, `local` own only, `other` copies only. Not forwarded
    // to peers: copies are added by this instance alone.
    exchange_scope: z.enum(['all', 'local', 'other']).optional(),
  })
);
export const MarkersBodySchema = withGeoSearchRefinement(
  MarkersSchemaBase.extend({
    limit: z.number().int().min(1),
    offset: z.number().int().min(0),
    cache_ttl_seconds: z.number().int().positive().optional(),
  })
);

export const MarkerResponseSchema = z.object({
  item_id: z.uuid(),
  item_domain: z.string(),
  item_instance_url: z.url().nullable(),
  item_locations: ItemLocationsArray,
  verification_status: z.enum(['pending', 'verified']).nullable().describe('The profile\'s verification status; null from an instance that does not send it.'),
  // Another exchange's record (from signals-search /v2/discover) carries what
  // its popup shows, since it cannot be fetched by id, and its item_network:
  // the id of the exchange that holds it. Own markers carry none of these.
  item_type: z.string().optional(),
  item_state: z.record(z.string(), z.unknown()).optional(),
  item_network: z.string().optional(),
});

// Only the fields an edit can change: anything else is a 400, so a body of
// ignored columns can't pass as an edit (signals-dpg#1149).
export const UpdateItemBodySchema = z
  .object({
    item_state: ItemInsertSchema.shape.item_state,
    item_locations: ItemLocationsArray,
  })
  .partial()
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update',
  });

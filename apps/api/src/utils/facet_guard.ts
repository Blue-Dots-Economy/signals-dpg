import {
  expandFilterValues,
  getDomainItemSchema,
  getDomainItemTypes,
  getFilterFieldEntries,
  isBooleanProperty,
  resolveRangeBuckets,
  type FilterFieldEntry,
  type NetworkConfigDocument,
  type RangeFilterBucket,
} from '@dpg/schemas';
import type {
  FacetValue,
  SignalsSearchFacetInput,
} from '@/services/signals_search_client';

export interface FacetSelection {
  field: string;
  values: FacetValue[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Declared, non-private fields of an item schema (the same
 * `properties[field].private === true` convention as item_state masking).
 * `arrayValued` (`type: 'array'`) tells the signals-search client which
 * filter op to use.
 */
export function resolveAllowedFacetFields(
  itemSchema: Record<string, unknown>
): Map<string, { arrayValued: boolean }> {
  const properties = isPlainObject(itemSchema.properties)
    ? itemSchema.properties
    : {};
  const allowed = new Map<string, { arrayValued: boolean }>();

  for (const [field, propertySchema] of Object.entries(properties)) {
    if (!isPlainObject(propertySchema) || propertySchema.private === true) {
      continue;
    }

    allowed.set(field, { arrayValued: propertySchema.type === 'array' });
  }

  return allowed;
}

/** Fields a caller may filter on (infra#57 `filterable` rule, via `getFilterFieldEntries`). */
export function resolveFilterableFacetFields(
  itemSchema: Record<string, unknown>
): Map<string, { arrayValued: boolean; booleanValued: boolean; entry: FilterFieldEntry }> {
  const allowed = new Map<
    string,
    { arrayValued: boolean; booleanValued: boolean; entry: FilterFieldEntry }
  >();
  for (const entry of getFilterFieldEntries(itemSchema)) {
    allowed.set(entry.field, {
      arrayValued: entry.property.type === 'array',
      booleanValued: isBooleanProperty(entry.property),
      entry,
    });
  }
  return allowed;
}

// signals-search can't OR clauses, so several buckets become one envelope range;
// non-adjacent buckets also match the gap between them (the native path is exact).
function bucketEnvelope(buckets: RangeFilterBucket[]): { min?: number; max?: number } {
  const mins = buckets.map((bucket) => bucket.min);
  const maxes = buckets.map((bucket) => bucket.max);
  const min = mins.includes(undefined) ? undefined : Math.min(...(mins as number[]));
  const max = maxes.includes(undefined) ? undefined : Math.max(...(maxes as number[]));
  return { ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
}

function toBooleanFacetValue(value: FacetValue): FacetValue {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

/**
 * Drops any client filter whose field is not a declared, non-private (and,
 * where the schema uses the marker, `filterable: true`) field of the item
 * schema; the client's field list is never trusted. `item_state` is already
 * the masked projection, but undeclared fields must not reach signals-search
 * either.
 */
export function resolveAllowedFacetFilters(
  networkConfig: NetworkConfigDocument,
  domain: string,
  itemType: string,
  selections: FacetSelection[]
): SignalsSearchFacetInput[] {
  const itemSchema = getDomainItemSchema(
    networkConfig,
    domain,
    itemType
  ) as Record<string, unknown>;
  const allowed = resolveFilterableFacetFields(itemSchema);

  return selections.flatMap((selection): SignalsSearchFacetInput[] => {
    const meta = allowed.get(selection.field);
    if (!meta) return [];

    const { range } = meta.entry;
    if (range) {
      // No declared bucket: send the labels as values so it matches nothing, not everything.
      const buckets = resolveRangeBuckets(range, selection.values);
      if (buckets.length === 0) {
        return [{ field: selection.field, values: selection.values, arrayValued: false }];
      }
      return [
        {
          field: selection.field,
          values: buckets.map((bucket) => bucket.label),
          range: { maxField: range.maxField, ...bucketEnvelope(buckets) },
        },
      ];
    }

    const values = meta.booleanValued
      ? selection.values.map(toBooleanFacetValue)
      : selection.values;
    return [
      {
        field: selection.field,
        values: expandFilterValues(meta.entry, values),
        arrayValued: meta.arrayValued,
      },
    ];
  });
}

/**
 * Server-side allowlist of non-private `item_state` keys a free-text `q` may
 * match, never the client's own list. With no `item_type` (e.g. a map
 * viewport) it unions every item type of the domain. An undefined
 * network/domain/item_type yields no fields, which makes the match
 * unsatisfiable rather than an error.
 */
export function resolveTextSearchFields(
  networkConfig: NetworkConfigDocument,
  domain: string,
  itemType: string | undefined
): string[] {
  let itemTypes: string[];
  try {
    itemTypes = itemType ? [itemType] : getDomainItemTypes(networkConfig, domain);
  } catch {
    return [];
  }

  const fields = new Set<string>();
  for (const type of itemTypes) {
    let schema: Record<string, unknown>;
    try {
      schema = getDomainItemSchema(networkConfig, domain, type) as Record<
        string,
        unknown
      >;
    } catch {
      continue;
    }
    for (const field of resolveAllowedFacetFields(schema).keys()) {
      fields.add(field);
    }
  }

  return [...fields];
}

import type { RJSFSchema } from '@rjsf/utils';
import {
  expandFilterValues,
  getFilterFieldEntries,
  resolveRangeBuckets,
  type RangeFilter,
} from '@dpg/schemas/filter_fields';
import type { DotNetworkDomain } from '@/engine/types';

/**
 * Derives filter groups from JSON Schema `enum` and `type: "array"` +
 * `items.enum` fields. Schema-driven; nothing is network-specific.
 */
export interface EnumFilterField {
  /** Property name from the JSON Schema, e.g. "looking_for". */
  key: string;
  /**
   * Human-readable label. Prefers the schema property's `title`; falls back
   * to humanizing the key (snake_case / camelCase → Title Case).
   */
  label: string;
  /** All possible option values for this field (unioned across schemas). */
  options: string[];
  /**
   * `true` when the field is `type:"array"` with `items.enum` (multi-value
   * per item). `false` when it is a simple `enum` (single value per item).
   */
  isArray: boolean;
  /** i18n key per option value, e.g. a boolean's "true" → Yes. */
  optionLabels?: Record<string, string>;
  /** Panel control; absent means `chips`. */
  widget?: 'chips' | 'radio' | 'toggle' | 'range';
  range?: RangeFilter;
  includeValues?: string[];
}

/** Display text for one option of a filter field, translated via `t`. */
export function filterOptionLabel(
  field: Pick<EnumFilterField, 'optionLabels'>,
  option: string,
  t: (key: string) => string,
): string {
  const key = field.optionLabels?.[option];
  return key ? t(key) : option;
}

const BOOLEAN_OPTION_LABELS: Record<string, string> = {
  true: 'filters.option_yes',
  false: 'filters.option_no',
};

/** Converts a snake_case or camelCase key to Title Case ("looking_for" → "Looking For"). */
export function humanizeKey(key: string): string {
  return key
    .replaceAll('_', ' ')
    .replaceAll(/([a-z])([A-Z])/g, '$1 $2')
    .replaceAll(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * One `EnumFilterField` per property with a non-empty top-level `enum`
 * (`isArray: false`) or `type: "array"` with `items.enum` (`isArray: true`).
 * Other shapes are ignored.
 */
function extractEnumFields(schema: RJSFSchema): EnumFilterField[] {
  const fields: EnumFilterField[] = [];

  // Same private/`filterable` rule as the API facet guards.
  for (const { field: key, property, range, includeValues } of getFilterFieldEntries(schema)) {
    const prop = property as RJSFSchema;
    const label = typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim() : humanizeKey(key);

    // `x-range-filter`: the options are the schema's bucket labels.
    if (range) {
      fields.push({
        key,
        label: range.title ?? label,
        options: range.buckets.map((bucket) => bucket.label),
        isArray: false,
        widget: 'range',
        range,
      });
      continue;
    }

    // Booleans only when explicitly marked; the toggle filters to `true` only.
    if (prop.type === 'boolean') {
      if ((property as { filterable?: unknown }).filterable === true) {
        fields.push({
          key,
          label,
          options: ['true'],
          isArray: false,
          optionLabels: BOOLEAN_OPTION_LABELS,
          widget: 'toggle',
        });
      }
      continue;
    }

    const enumWidget = includeValues ? ('radio' as const) : ('chips' as const);
    const enumExtras = includeValues ? { includeValues } : {};

    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      const options = prop.enum
        .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
        .map(String);
      if (options.length > 0) {
        fields.push({ key, label, options, isArray: false, widget: enumWidget, ...enumExtras });
      }
      continue;
    }

    if (
      prop.type === 'array' &&
      prop.items !== null &&
      typeof prop.items === 'object' &&
      !Array.isArray(prop.items)
    ) {
      const items = prop.items as RJSFSchema;
      if (Array.isArray(items.enum) && items.enum.length > 0) {
        const options = items.enum
          .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
          .map(String);
        if (options.length > 0) {
          fields.push({ key, label, options, isArray: true, widget: enumWidget, ...enumExtras });
        }
      }
    }
  }

  return fields;
}

/**
 * Derives enum filter fields from several schemas. For a key in more than one
 * schema, the first `label` and `isArray` win and `options` are unioned in
 * first-seen order. Fields keep declaration order across schemas.
 */
export function getEnumFilterFields(schemas: RJSFSchema[]): EnumFilterField[] {
  const byKey = new Map<
    string,
    {
      label: string;
      optionsSet: Set<string>;
      options: string[];
      isArray: boolean;
      optionLabels?: Record<string, string>;
      widget: EnumFilterField['widget'];
      range?: RangeFilter;
      includeValues?: string[];
    }
  >();

  for (const schema of schemas) {
    for (const field of extractEnumFields(schema)) {
      const existing = byKey.get(field.key);
      if (!existing) {
        byKey.set(field.key, {
          label: field.label,
          optionsSet: new Set(field.options),
          options: [...field.options],
          isArray: field.isArray,
          optionLabels: field.optionLabels,
          widget: field.widget,
          range: field.range,
          includeValues: field.includeValues,
        });
      } else {
        for (const opt of field.options) {
          if (!existing.optionsSet.has(opt)) {
            existing.optionsSet.add(opt);
            existing.options.push(opt);
          }
        }
      }
    }
  }

  return Array.from(byKey.entries()).map(
    ([key, { label, options, isArray, optionLabels, widget, range, includeValues }]) => ({
      key,
      label,
      options,
      isArray,
      widget,
      ...(optionLabels ? { optionLabels } : {}),
      ...(range ? { range } : {}),
      ...(includeValues ? { includeValues } : {}),
    }),
  );
}

/**
 * Enum filter fields for every item schema (and `default_item_schemas.profile`)
 * of the given domains. The map and list views use the same set: the schema's
 * `filterable: true` fields when it marks any, else every declared, non-private
 * enum field (infra#57; see `getFilterFieldEntries`).
 */
export function getEnumFilterFieldsForDomains(domains: DotNetworkDomain[]): EnumFilterField[] {
  const schemas: RJSFSchema[] = [];
  for (const domain of domains) {
    if (domain.item_schemas) {
      for (const schema of Object.values(domain.item_schemas)) {
        schemas.push(schema);
      }
    }
    if (domain.default_item_schemas?.profile) {
      schemas.push(domain.default_item_schemas.profile);
    }
  }
  return getEnumFilterFields(schemas);
}

/**
 * Applies `selectedFields` (fieldKey → selected values) to one item's data:
 * AND across fields, OR within a field. An item without the field passes that
 * check, so a provider field does not exclude seeker items. An array value
 * passes if it intersects the selection.
 */
export function itemPassesEnumFilters(
  data: Record<string, unknown>,
  selectedFields: Record<string, string[]>,
  enumFields: EnumFilterField[],
): boolean {
  const fieldMeta = new Map<string, EnumFilterField>();
  for (const f of enumFields) {
    fieldMeta.set(f.key, f);
  }

  for (const [key, selectedValues] of Object.entries(selectedFields)) {
    if (selectedValues.length === 0) continue; // no selection → don't filter

    const meta = fieldMeta.get(key);

    // A range filter owns two fields; an item carrying either one is in scope
    // and must have both to match.
    if (meta?.range) {
      if (!(key in data) && !(meta.range.maxField in data)) continue;
      if (!itemOverlapsRangeBuckets(data, key, meta.range, selectedValues)) return false;
      continue;
    }

    // Absent field passes.
    if (!(key in data)) continue;

    const itemValue = data[key];

    const isArray = meta?.isArray ?? Array.isArray(itemValue);
    const wanted = meta ? expandFilterValues(meta, selectedValues).map(String) : selectedValues;

    if (isArray) {
      if (!Array.isArray(itemValue)) {
        // Malformed data: treat the single value as a one-element array.
        const strVal = String(itemValue);
        if (!wanted.includes(strVal)) return false;
      } else {
        const itemArr = (itemValue as unknown[]).map(String);
        const intersects = itemArr.some((v) => wanted.includes(v));
        if (!intersects) return false;
      }
    } else {
      const strVal = itemValue === null || itemValue === undefined ? '' : String(itemValue);
      if (!wanted.includes(strVal)) return false;
    }
  }

  return true;
}

function numericValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Same overlap rule as the server: the item's [min, max] overlaps a selected
 * bucket. An item missing either value never matches, even an open bucket.
 */
function itemOverlapsRangeBuckets(
  data: Record<string, unknown>,
  key: string,
  range: RangeFilter,
  selectedLabels: string[],
): boolean {
  const itemMin = numericValue(data[key]);
  const itemMax = numericValue(data[range.maxField]);
  if (itemMin === undefined || itemMax === undefined) return false;
  return resolveRangeBuckets(range, selectedLabels).some(
    (bucket) =>
      (bucket.max === undefined || itemMin <= bucket.max) &&
      (bucket.min === undefined || itemMax >= bucket.min),
  );
}

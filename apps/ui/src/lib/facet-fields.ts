import type { RJSFSchema } from '@rjsf/utils';
import { getFilterFieldEntries } from '@dpg/schemas/filter_fields';
import type { DotNetworkDomain } from '@/engine/types';
import { humanizeKey } from '@/lib/enum-filters';

/** The facet fields of ONE item schema the server will honour, key → label. */
function facetFieldsOfSchema(schema: RJSFSchema | undefined): Array<[string, string]> {
  return getFilterFieldEntries(schema).map(({ field, property, range }) => {
    const title = typeof property.title === 'string' ? property.title : '';
    return [field, range?.title || title || humanizeKey(field)];
  });
}

/**
 * The facet fields a domain honours, field key → label (range `title`, else
 * schema `title`, else the humanized key).
 *
 * Mirrors the server's `resolveFilterableFacetFields` (apps/api/src/utils/facet_guard.ts):
 * a field is a valid facet when declared in the item schema's `properties`, not
 * `private: true`, and, once the schema uses the marker, `filterable: true`
 * (`getFilterFieldEntries`). The server drops any other facet silently (no 4xx, so
 * private fields cannot be probed), leaving the domain unfiltered while the UI
 * thinks the filter is active. Broader than `getEnumFilterFieldsForDomains`,
 * which returns only enum fields for rendering chip groups.
 */
export function resolveFacetFieldLabels(
  domains: readonly DotNetworkDomain[],
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const domain of domains) {
    for (const schema of Object.values(domain.item_schemas ?? {})) {
      for (const [field, label] of facetFieldsOfSchema(schema as RJSFSchema)) {
        // The first domain to declare a field names it.
        out[field] ??= label;
      }
    }
  }

  return out;
}

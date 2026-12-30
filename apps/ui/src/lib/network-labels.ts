import type { RJSFSchema } from '@rjsf/utils';
import { NetworkLabelsBodySchema, type LabelTree, type NetworkLabelsBody } from '@dpg/schemas/network_labels';
import type { DotNetworkAction, DotNetworkDomain, DotNetworkSchema } from '@/engine/types';
import { createApiClient } from './api-client';

/**
 * Network labels (signals-dpg#809): the network's own text (field names,
 * options, headings, domain text) in the user's language, laid over a copy of
 * the network config so every screen that reads the config shows it.
 * Stored values (`enum`) never change; only what is displayed does.
 */

const client = createApiClient();

/** GET /api/v1/networks/{network_id}/labels in `locale`; the server falls back to English. */
export async function fetchNetworkLabels(networkId: string, locale: string): Promise<NetworkLabelsBody> {
  const response = await client.get<unknown>(`/api/v1/networks/${encodeURIComponent(networkId)}/labels`, {
    headers: { 'Accept-Language': locale },
  });
  return NetworkLabelsBodySchema.parse(response.data);
}

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
// Labels arrive validated by NetworkLabelsBodySchema, so any object node is a label group.
const isTree = (v: unknown): v is LabelTree => isObject(v);
const group = (v: unknown): LabelTree | undefined => (isTree(v) ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

/** A copy of `target` with each listed string field taken from `labels` where it has one. */
function withText<T extends object>(target: T, labels: LabelTree | undefined, keys: readonly string[]): T {
  const patch: Record<string, string> = {};
  for (const key of keys) {
    const value = text(labels?.[key]);
    if (value !== undefined && typeof Reflect.get(target, key) === 'string') patch[key] = value;
  }
  return Object.assign({}, target, patch);
}

const PROPERTY_TEXT = ['title', 'description', 'placeholder', 'x-error-message'] as const;

function localizeProperty(property: unknown, labels: LabelTree | undefined): unknown {
  if (!isObject(property) || !labels) return property;
  const out = withText(property, labels, PROPERTY_TEXT);
  const options = group(labels.enum);
  if (Array.isArray(property.enum) && options) {
    // Fall back to `enumNames` only when it names every option, else a name lands on the wrong option.
    const names: unknown[] =
      Array.isArray(property.enumNames) && property.enumNames.length === property.enum.length ? property.enumNames : [];
    out.enumNames = property.enum.map((value, i) => text(options[String(value)]) ?? text(names[i]) ?? String(value));
  }
  if (isObject(property.items)) out.items = localizeProperty(property.items, group(labels.items));
  if (isObject(property.properties)) out.properties = localizeProperties(property.properties, group(labels.properties));
  return out;
}

function localizeProperties(properties: JsonObject, labels: LabelTree | undefined): JsonObject {
  if (!labels) return properties;
  return Object.fromEntries(Object.entries(properties).map(([name, prop]) => [name, localizeProperty(prop, group(labels[name]))]));
}

function localizeLayout(layout: unknown, sections: LabelTree | undefined): unknown {
  if (!isObject(layout) || !Array.isArray(layout.sections) || !sections) return layout;
  return {
    ...layout,
    sections: layout.sections.map((section) =>
      isObject(section) && typeof section.title === 'string'
        ? { ...section, title: text(sections[section.title]) ?? section.title }
        : section,
    ),
  };
}

/** One item or action-form schema with its title, section names and field text translated. */
export function localizeSchema<S extends RJSFSchema>(schema: S, labels: LabelTree | undefined): S {
  if (!labels) return schema;
  const out = withText(schema, labels, ['title', 'description']);
  const layout = Reflect.get(schema, 'x-form-layout');
  if (layout !== undefined) Reflect.set(out, 'x-form-layout', localizeLayout(layout, group(labels.sections)));
  if (isObject(schema.properties)) Reflect.set(out, 'properties', localizeProperties(schema.properties, group(labels.properties)));
  return out;
}

function localizeDomain(domain: DotNetworkDomain, labels: LabelTree | undefined, schemas: LabelTree | undefined): DotNetworkDomain {
  const own = group(labels?.[domain.id]);
  const out = withText(domain, own, ['description', 'label', 'my_items_label']);
  const prompt = group(own?.profile_completion_prompt);
  if (domain.profile_completion_prompt && prompt) {
    out.profile_completion_prompt = withText(domain.profile_completion_prompt, prompt, ['heading', 'body']);
  }
  if (domain.item_schemas) {
    out.item_schemas = Object.fromEntries(
      Object.entries(domain.item_schemas).map(([itemType, schema]) => [
        itemType,
        localizeSchema(schema, group(schemas?.[`${domain.id}/${itemType}`])),
      ]),
    );
  }
  return out;
}

function localizeAction(action: DotNetworkAction, labels: LabelTree | undefined): DotNetworkAction {
  if (!labels) return action;
  const interactions = group(labels.interactions);
  const out = withText(action, labels, ['description']);
  out.interactions = action.interactions.map((interaction) => {
    const forms = group(interactions?.[`${interaction.from_domain}->${interaction.to_domain}`]);
    return {
      ...interaction,
      requirement_schema: localizeSchema(interaction.requirement_schema, group(forms?.requirement_schema)),
      ...(interaction.event_schema ? { event_schema: localizeSchema(interaction.event_schema, group(forms?.event_schema)) } : {}),
    };
  });
  return out;
}

/** A copy of `network` with its text in the labels' language. Absent labels leave it as is. */
export function localizeNetwork(network: DotNetworkSchema, labels: LabelTree | null | undefined): DotNetworkSchema {
  if (!labels) return network;
  const domains = group(labels.domains);
  const schemas = group(labels.schemas);
  const actions = group(labels.actions);
  const out = withText(network, group(labels.network), ['display_name', 'description']);
  out.domains = network.domains.map((d) => localizeDomain(d, domains, schemas));
  out.actions = Object.fromEntries(
    Object.entries(network.actions ?? {}).map(([id, a]) => [id, localizeAction(a, group(actions?.[id]))]),
  );
  return out;
}

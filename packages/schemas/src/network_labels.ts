import { z } from 'zod';

// Network labels (signals-dpg#809): user-facing network text keyed like `network.json`, one `locales/<lang>.json` per
// language. English is built from `network.json` itself (`buildEnglishLabels`), so it cannot drift.

/** ISO 639 language code, lower case: `en`, `hi`, `kok`. */
export const LocaleCode = z.string().regex(/^[a-z]{2,3}$/, 'expected a lower-case ISO 639 language code');
export type LocaleCode = z.infer<typeof LocaleCode>;

/** `network.json` `languages` block: the default language and every language it offers. */
export const NetworkLanguagesSchema = z
  .object({
    default: LocaleCode,
    supported: z.array(LocaleCode).min(1),
  })
  .refine((l) => l.supported.includes(l.default), {
    message: 'languages.default must be one of languages.supported',
    path: ['default'],
  });
export type NetworkLanguages = z.infer<typeof NetworkLanguagesSchema>;

export type LabelTree = { [key: string]: string | LabelTree };
export const LabelTreeSchema: z.ZodType<LabelTree> = z.lazy(() =>
  z.record(z.string(), z.union([z.string(), LabelTreeSchema])),
);

/** Body of `GET /api/v1/networks/{network_id}/labels`, as a client reads it. */
export const NetworkLabelsBodySchema = z.object({
  network_id: z.string(),
  locale: z.string(),
  labels: LabelTreeSchema,
});
export type NetworkLabelsBody = z.infer<typeof NetworkLabelsBodySchema>;

/** A `locales/<lang>.json` file. `_review.pending` lists machine-drafted label paths awaiting a reader's check. */
export const NetworkLocaleFileSchema = z
  .object({
    _review: z.object({ pending: z.array(z.string()) }).optional(),
  })
  .catchall(LabelTreeSchema);
export type NetworkLocaleFile = z.infer<typeof NetworkLocaleFileSchema>;

/** Drops `_review`: it is for CI and reviewers, never for users. */
export function localeFileLabels(file: NetworkLocaleFile): LabelTree {
  const labels: LabelTree = {};
  for (const [key, value] of Object.entries(file)) {
    if (key !== '_review' && (typeof value === 'string' || isTree(value))) labels[key] = value;
  }
  return labels;
}

type JsonObject = Record<string, unknown>;
export const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
// Any object node is a group; strings are checked where they are read.
export const isTree = (v: unknown): v is LabelTree => isObject(v);

/** A property's `enumNames`, only when it names every `enum` option with a string; else a name would land on the wrong option. */
export function enumNamesOf(property: unknown): string[] | null {
  if (!isObject(property) || !Array.isArray(property.enum) || !Array.isArray(property.enumNames)) return null;
  const names: unknown[] = property.enumNames;
  if (names.length !== property.enum.length) return null;
  return names.every((n): n is string => typeof n === 'string') ? names : null;
}

function put(target: LabelTree, key: string, value: unknown): void {
  if (typeof value === 'string' && value.trim() !== '') target[key] = value;
}
function putTree(target: LabelTree, key: string, value: LabelTree): void {
  if (Object.keys(value).length > 0) target[key] = value;
}

/** Labels of one JSON schema: title, description, section titles and every property, recursively. */
export function schemaLabels(schema: unknown): LabelTree {
  const out: LabelTree = {};
  if (!isObject(schema)) return out;
  put(out, 'title', schema.title);
  put(out, 'description', schema.description);

  const layout = schema['x-form-layout'];
  if (isObject(layout) && Array.isArray(layout.sections)) {
    const sections: LabelTree = {};
    for (const section of layout.sections) {
      if (isObject(section) && typeof section.title === 'string') put(sections, section.title, section.title);
    }
    putTree(out, 'sections', sections);
  }

  if (isObject(schema.properties)) {
    const properties: LabelTree = {};
    for (const [name, property] of Object.entries(schema.properties)) {
      putTree(properties, name, propertyLabels(property));
    }
    putTree(out, 'properties', properties);
  }
  return out;
}

function propertyLabels(property: unknown): LabelTree {
  const out: LabelTree = {};
  if (!isObject(property)) return out;
  put(out, 'title', property.title);
  put(out, 'description', property.description);
  put(out, 'placeholder', property.placeholder);
  put(out, 'x-error-message', property['x-error-message']);
  putTree(out, 'enum', enumLabels(property));
  if (isObject(property.items)) putTree(out, 'items', propertyLabels(property.items));
  if (isObject(property.properties)) {
    const nested = schemaLabels({ properties: property.properties }).properties;
    if (isTree(nested)) putTree(out, 'properties', nested);
  }
  return out;
}

/** Option label per stored value: its `enumNames` entry ({@link enumNamesOf}), else the value itself. */
function enumLabels(property: JsonObject): LabelTree {
  const out: LabelTree = {};
  if (!Array.isArray(property.enum)) return out;
  const names = enumNamesOf(property) ?? [];
  property.enum.forEach((value, i) => {
    if (typeof value === 'string') put(out, value, names[i] ?? value);
  });
  return out;
}

function domainLabels(domain: JsonObject): LabelTree {
  const labels: LabelTree = {};
  put(labels, 'description', domain.description);
  put(labels, 'label', domain.label);
  put(labels, 'my_items_label', domain.my_items_label);
  if (isObject(domain.profile_completion_prompt)) {
    const prompt: LabelTree = {};
    put(prompt, 'heading', domain.profile_completion_prompt.heading);
    put(prompt, 'body', domain.profile_completion_prompt.body);
    putTree(labels, 'profile_completion_prompt', prompt);
  }
  return labels;
}

function actionLabels(action: JsonObject): LabelTree {
  const labels: LabelTree = {};
  put(labels, 'description', action.description);
  const interactions: LabelTree = {};
  for (const interaction of Array.isArray(action.interactions) ? action.interactions : []) {
    if (!isObject(interaction)) continue;
    const forms: LabelTree = {};
    putTree(forms, 'requirement_schema', schemaLabels(interaction.requirement_schema));
    putTree(forms, 'event_schema', schemaLabels(interaction.event_schema));
    putTree(interactions, `${String(interaction.from_domain)}->${String(interaction.to_domain)}`, forms);
  }
  putTree(labels, 'interactions', interactions);
  return labels;
}

/** The English labels of a network, read from its `network.json`. */
export function buildEnglishLabels(network: unknown): LabelTree {
  const out: LabelTree = {};
  if (!isObject(network)) return out;

  const meta: LabelTree = {};
  put(meta, 'display_name', network.display_name);
  put(meta, 'description', network.description);
  putTree(out, 'network', meta);

  const domains: LabelTree = {};
  const schemas: LabelTree = {};
  for (const domain of Array.isArray(network.domains) ? network.domains : []) {
    if (!isObject(domain) || typeof domain.id !== 'string') continue;
    putTree(domains, domain.id, domainLabels(domain));
    for (const [itemType, schema] of Object.entries(isObject(domain.item_schemas) ? domain.item_schemas : {})) {
      putTree(schemas, `${domain.id}/${itemType}`, schemaLabels(schema));
    }
  }
  putTree(out, 'domains', domains);
  putTree(out, 'schemas', schemas);

  const actions: LabelTree = {};
  for (const [actionId, action] of Object.entries(isObject(network.actions) ? network.actions : {})) {
    if (isObject(action)) putTree(actions, actionId, actionLabels(action));
  }
  putTree(out, 'actions', actions);
  return out;
}

/** `over` laid on `base`: a non-empty translation wins. Keeps `base`'s shape, so a label for a removed field is dropped. */
export function mergeLabels(base: LabelTree, over: LabelTree): LabelTree {
  const out: LabelTree = { ...base };
  for (const [key, current] of Object.entries(base)) {
    const value = over[key];
    if (typeof current === 'string') {
      if (typeof value === 'string' && value.trim() !== '') out[key] = value;
    } else if (value !== undefined && isTree(value)) {
      out[key] = mergeLabels(current, value);
    }
  }
  return out;
}
